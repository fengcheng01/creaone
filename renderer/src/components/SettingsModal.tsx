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
import { confirmDiscardUnsavedChanges } from "../utils/unsavedChanges";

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
  mcp: "IDEA 订阅 导入 工具服务器",
  about: "检查更新 下载"
};

export const SettingsModal: React.FC = () => {
  const { settingsOpen, settingsTab, closeSettings, setSettingsTab, updateCheckResult } = useWorkbench();
  const [query, setQuery] = React.useState("");
  const dialogRef = useRef<HTMLDialogElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);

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

  if (!settingsOpen) return null;

  const requestClose = async () => {
    if (await confirmDiscardUnsavedChanges("settings")) closeSettings();
  };
  const requestTab = async (next: SettingsTabType) => {
    if (next === settingsTab) return;
    if (await confirmDiscardUnsavedChanges("settings")) {
      setSettingsTab(next);
      setQuery("");
    }
  };

  const matches = MODAL_TABS.filter(tab =>
    [tab.label, MODAL_TAB_DESCS[tab.id], SEARCH_ALIASES[tab.id]].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  const currentTabMeta = MODAL_TABS.find((t) => t.id === settingsTab) ?? MODAL_TABS[0];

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
              if (event.key === "Enter" && matches.length) {
                event.preventDefault();
                setSettingsTab(matches[0].id);
                setQuery("");
              }
            }} />
          {!matches.length && <span role="status" className="settings-section">无匹配设置</span>}
          {matches.map((tab) => (
            <React.Fragment key={tab.id}>
              {!query && headings[tab.id] && <span className="settings-section">{headings[tab.id]}</span>}
              <button
                type="button"
                className={`modal-tab ${settingsTab === tab.id ? "active" : ""}`}
                aria-current={settingsTab === tab.id ? "page" : undefined}
                onClick={() => void requestTab(tab.id)}
              >
                <tab.icon size={15} /><span>{tab.label}</span>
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
              <span className="modal-head-title">{currentTabMeta.label}</span>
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
