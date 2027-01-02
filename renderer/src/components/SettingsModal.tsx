import { focusAdjacentButton } from "../utils/buttonNavigation";
/**
 * 设置与扩展中心模态弹窗组件
 */

import React, { useEffect, useRef } from "react";
import {
  Bot, Boxes, Brain, Cable, CircleHelp, Keyboard, KeyRound, Palette, Puzzle,
  ShieldCheck, SlidersHorizontal, X, type LucideIcon
} from "lucide-react";
import type { SettingsTabType } from "../types/contract";
import { useWorkbench } from "../stores/workbench";
import { PluginsSkillsTab } from "./settings/PluginsSkillsTab";
import { ModelsSecurityTab } from "./settings/ModelsSecurityTab";
import { McpServersTab } from "./settings/McpServersTab";
import { MemoryTab } from "./settings/MemoryTab";
import { ScenesConfigTab } from "./settings/ScenesConfigTab";
import { HarnessesTab } from "./settings/HarnessesTab";
import { OrchestrationTab } from "./settings/OrchestrationTab";
import { AboutUpdateTab } from "./settings/AboutUpdateTab";
import { AppearanceTab } from "./settings/AppearanceTab";
import { ShortcutsTab } from "./settings/ShortcutsTab";
import { confirmDiscardUnsavedChanges, createExclusiveAsyncGate } from "../utils/unsavedChanges";
import { searchSettingsItems, type SettingsSearchItem } from "../utils/settingsSearch";
import { resolveSettingsSaveMode } from "../utils/commandPalette";

const MODAL_TABS: Array<{ id: SettingsTabType; label: string; icon: LucideIcon }> = [
  { id: "models", label: "模型服务", icon: KeyRound },
  { id: "harnesses", label: "Agent 引擎", icon: Bot },
  { id: "preferences", label: "权限与偏好", icon: ShieldCheck },
  { id: "appearance", label: "外观与字体", icon: Palette },
  { id: "shortcuts", label: "快捷键", icon: Keyboard },
  { id: "scenes", label: "场景与行为", icon: SlidersHorizontal },
  { id: "memory", label: "两级记忆", icon: Brain },
  { id: "plugins", label: "插件与技能", icon: Puzzle },
  { id: "mcp", label: "MCP 服务", icon: Cable },
  { id: "orchestration", label: "多 Agent 编排", icon: Boxes },
  { id: "about", label: "版本与更新", icon: CircleHelp }
];

const MODAL_TAB_DESCS: Record<SettingsTabType, string> = {
  models: "管理全局辅助模型、供应商连接与模型能力规格",
  harnesses: "管理本地内置引擎与 Claude Code、Codex 等外部引擎",
  preferences: "默认引擎、新会话审批策略、低内存与本机诊断",
  appearance: "浅色/石墨暗色主题与 UI / 正文 / 代码独立字体",
  shortcuts: "自定义全局与对话常用快捷键",
  scenes: "配置研发、排障、评审、办公等场景提示模板",
  memory: "管理工作空间级与用户级长期记忆",
  plugins: "启用或配置内置工作法 Skill 与扩展插件",
  mcp: "接入外部工具服务器与权限范围",
  orchestration: "设置固定闭环角色池与自由流程图默认策略",
  about: "查看当前版本、签名校验与自动更新状态"
};

const headings: Partial<Record<SettingsTabType, string>> = {
  models: "基础配置", appearance: "使用习惯", plugins: "工具与协作", about: "应用"
};

const SEARCH_ALIASES: Partial<Record<SettingsTabType, string>> = {
  models: "API Key 密钥 价格 上下文 Magpie",
  harnesses: "Pi CLI 共享 ACP",
  preferences: "电脑操作 截图 视觉 数据库 存储 草稿 托盘",
  appearance: "动画 动效 字号 主题",
  shortcuts: "热键 唤起",
  mcp: "IDEA 工具服务器 连接",
  about: "检查更新 下载"
};

/**
 * 跳页后按稳定设置项 ID 定位：先自动展开所属折叠区域（details 或
 * aria-controls 控制的 hidden 区，如外观「高级」），等展开渲染后再
 * 滚动、高亮并聚焦命中控件；不靠文案猜测位置。
 */
function locateSettingsItem(settingId: string, attempts = 0) {
  const body = document.querySelector(".settings-dialog .modal-body");
  const target = body?.querySelector<HTMLElement>(
    `[data-setting-id="${CSS.escape(settingId)}"]`,
  );
  if (!body || !target) {
    if (attempts < 10) window.setTimeout(() => locateSettingsItem(settingId, attempts + 1), 60);
    return;
  }
  let expanded = false;
  for (let el = target.parentElement; el && el !== body; el = el.parentElement) {
    if (el instanceof HTMLDetailsElement && !el.open) {
      el.open = true;
      expanded = true;
    }
    if (el.hidden && el.id) {
      const toggle = body.querySelector<HTMLElement>(
        `[aria-controls="${CSS.escape(el.id)}"][aria-expanded="false"]`,
      );
      if (toggle) {
        toggle.click();
        expanded = true;
      }
    }
  }
  if (expanded && attempts < 10) {
    window.setTimeout(() => locateSettingsItem(settingId, attempts + 1), 60);
    return;
  }
  target.scrollIntoView({ block: "center" });
  target.classList.add("settings-search-highlight");
  window.setTimeout(() => target.classList.remove("settings-search-highlight"), 2400);
  // 优先聚焦输入类控件本身（如字号数字框），其次才是行内按钮。
  const candidates = target.matches("button, input, select, textarea, [tabindex]")
    ? [target]
    : [
        ...target.querySelectorAll<HTMLElement>("input:not([type=hidden]), select, textarea"),
        ...target.querySelectorAll<HTMLElement>("button, [tabindex]"),
      ];
  const focusable = candidates.find(el =>
    !el.hasAttribute("disabled") && el.getClientRects().length > 0);
  focusable?.focus({ preventScroll: true });
}

export const SettingsModal: React.FC = () => {
  const { settingsOpen, settingsTab, closeSettings, setSettingsTab, updateCheckResult } = useWorkbench();
  const [query, setQuery] = React.useState("");
  const dialogRef = useRef<HTMLDialogElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const leaveGateRef = useRef(createExclusiveAsyncGate());

  useEffect(() => {
    if (!settingsOpen) { setQuery(""); return; }
    const dialog = dialogRef.current;
    if (!dialog) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body && !dialog.contains(active)) {
      returnFocusRef.current = active;
    }
    if (!dialog.open) dialog.showModal();
    dialog.querySelector<HTMLElement>(".modal-tab.active")?.focus();
    return () => {
      if (dialog.open) dialog.close();
      if (returnFocusRef.current?.isConnected) returnFocusRef.current.focus();
    };
  }, [settingsOpen, closeSettings]);

  // 响应全局命令中枢发起的设置项精确定位请求。
  useEffect(() => {
    if (!settingsOpen) return;
    const onLocate = (event: Event) => {
      const settingId = (event as CustomEvent<{ settingId?: string }>).detail?.settingId;
      if (settingId) locateSettingsItem(settingId);
    };
    window.addEventListener("creaone:locate-setting", onLocate);
    return () => window.removeEventListener("creaone:locate-setting", onLocate);
  }, [settingsOpen]);

  if (!settingsOpen) return null;

  // 所有离开路径（切分类、搜索回车、关闭/Esc/遮罩）共用同一未保存确认与串行门禁，
  // 确认打开期间的第二次请求被拒绝，避免排队后连跳两次或静默丢草稿。
  const requestClose = async () => {
    await leaveGateRef.current.run(async () => {
      if (await confirmDiscardUnsavedChanges("settings")) closeSettings();
    });
  };
  const requestTab = async (next: SettingsTabType, settingId?: string) => {
    if (next === settingsTab) {
      setQuery("");
      if (settingId) locateSettingsItem(settingId);
      return;
    }
    await leaveGateRef.current.run(async () => {
      if (await confirmDiscardUnsavedChanges("settings")) {
        setSettingsTab(next);
        setQuery("");
        if (settingId) window.setTimeout(() => locateSettingsItem(settingId), 60);
      }
    });
  };
  const requestItem = (item: SettingsSearchItem) => void requestTab(item.tab, item.id);

  const matches = MODAL_TABS.filter(tab =>
    [tab.label, MODAL_TAB_DESCS[tab.id], SEARCH_ALIASES[tab.id]].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  const itemMatches = searchSettingsItems(query);
  const currentTabMeta = MODAL_TABS.find((t) => t.id === settingsTab) ?? MODAL_TABS[0];
  const saveModeMeta = resolveSettingsSaveMode(currentTabMeta.id);
  // 过滤时保留当前分类并标注，避免导航与内容对不上。
  const navTabs = query && !matches.some(tab => tab.id === settingsTab)
    ? [currentTabMeta, ...matches]
    : matches;

  return (
    <dialog
      ref={dialogRef}
      className="settings-dialog"
      aria-labelledby="settings-title"
      onCancel={(event) => {
        event.preventDefault();
        void requestClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) void requestClose();
      }}
    >
      <div className={`modal-shell${settingsTab === "harnesses" ? " is-harness-settings" : ""}`}>
        {/* 左侧导航 Tab */}
        <nav className="modal-nav" aria-label="设置分类">
          <h2 id="settings-title" className="modal-nav-title">设置</h2>
          <input className="settings-search" type="search" aria-label="搜索设置" placeholder="搜索设置"
            value={query} onChange={event => setQuery(event.target.value)}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Escape" && query) {
                event.preventDefault();
                setQuery("");
              }
              if (event.key === "ArrowDown" && query.trim()) {
                event.preventDefault();
                event.currentTarget.closest("nav")?.querySelector<HTMLButtonElement>(".settings-search-result")?.focus();
              }
              if (event.key === "Enter" && query.trim() && (itemMatches.length || matches.length)) {
                event.preventDefault();
                if (itemMatches.length) requestItem(itemMatches[0]);
                else void requestTab(matches[0].id);
              }
            }} />
          {query && itemMatches.length > 0 && (
            <div className="settings-search-results" role="group" aria-label="匹配的设置项" onKeyDown={event => {
              if (event.key === "ArrowUp" && event.target === event.currentTarget.firstElementChild) {
                event.preventDefault();
                event.currentTarget.closest("nav")?.querySelector<HTMLInputElement>(".settings-search")?.focus();
              } else focusAdjacentButton(event, "vertical");
            }}>
              {itemMatches.slice(0, 6).map(item => (
                <button key={item.tab + item.label} type="button" className="settings-search-result"
                  onClick={() => requestItem(item)}>
                  <span>{item.label}</span>
                  <small>{MODAL_TABS.find(tab => tab.id === item.tab)?.label}</small>
                </button>
              ))}
            </div>
          )}
          {query && !matches.length && !itemMatches.length && (
            <div role="status" className="settings-section settings-search-empty">
              <span>无匹配设置。试试：</span>
              <div className="settings-search-suggestions">
                {["字号", "托盘", "快捷键", "MCP 共享"].map((term) => (
                  <button
                    key={term}
                    type="button"
                    className="search-suggest-chip"
                    onClick={() => setQuery(term)}
                  >
                    {term}
                  </button>
                ))}
              </div>
            </div>
          )}
          {navTabs.map((tab) => (
            <React.Fragment key={tab.id}>
              {!query && headings[tab.id] && <span className="settings-section">{headings[tab.id]}</span>}
              <button
                type="button"
                className={`modal-tab ${settingsTab === tab.id ? "active" : ""}`}
                aria-current={settingsTab === tab.id ? "page" : undefined}
                onClick={() => void requestTab(tab.id)}
              >
                <tab.icon size={15} /><span>{tab.label}</span>
                {query && settingsTab === tab.id && <small className="settings-current-badge">当前</small>}
                {tab.id === "about" && updateCheckResult?.hasUpdate && (
                  <span className="modal-tab-dot" title="发现可用新版本" />
                )}
              </button>
            </React.Fragment>
          ))}
        </nav>

        {/* 右侧主体内容 */}
        <div className="modal-main">
          <div className="modal-head">
            <div className="modal-head-copy">
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <span className="modal-head-title">{currentTabMeta.label}</span>
                <span className={`settings-save-mode-badge is-${saveModeMeta.mode}`}>
                  {saveModeMeta.label}
                </span>
              </div>
              <span className="modal-head-desc">{MODAL_TAB_DESCS[currentTabMeta.id]}</span>
            </div>
            <button type="button" className="icon-btn" aria-label="关闭设置" onClick={() => void requestClose()}>
              <X size={17} />
            </button>
          </div>

          <div className="modal-body" data-tab={settingsTab} key={settingsTab}>
            {settingsTab === "plugins" && <PluginsSkillsTab />}
            {(settingsTab === "models" || settingsTab === "preferences") && <ModelsSecurityTab />}
            {settingsTab === "appearance" && <AppearanceTab />}
            {settingsTab === "shortcuts" && <ShortcutsTab />}
            {settingsTab === "harnesses" && <HarnessesTab />}
            {settingsTab === "orchestration" && <OrchestrationTab />}
            {settingsTab === "mcp" && <McpServersTab />}
            {settingsTab === "memory" && <MemoryTab />}
            {settingsTab === "scenes" && <ScenesConfigTab />}
            {settingsTab === "about" && <AboutUpdateTab />}
          </div>
        </div>
      </div>
    </dialog>
  );
};
