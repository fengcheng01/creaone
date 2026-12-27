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

export const SettingsModal: React.FC = () => {
  const { settingsOpen, settingsTab, closeSettings, setSettingsTab, updateCheckResult } = useWorkbench();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!settingsOpen) return;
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

  const currentTabMeta = MODAL_TABS.find((t) => t.id === settingsTab) ?? MODAL_TABS[0];

  return (
    <dialog
      ref={dialogRef}
      className="settings-dialog"
      aria-labelledby="settings-title"
      onCancel={(event) => {
        event.preventDefault();
        closeSettings();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) closeSettings();
      }}
    >
      <div className={`modal-shell${settingsTab === "harnesses" ? " is-harness-settings" : ""}`}>
        {/* 左侧导航 Tab */}
        <nav className="modal-nav" aria-label="设置分类">
          <h2 id="settings-title" className="modal-nav-title">设置</h2>
          {MODAL_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`modal-tab ${settingsTab === tab.id ? "active" : ""}`}
              aria-current={settingsTab === tab.id ? "page" : undefined}
              onClick={() => setSettingsTab(tab.id)}
            >
              <tab.icon size={15} /><span>{tab.label}</span>
              {tab.id === "about" && updateCheckResult?.hasUpdate && (
                <span className="modal-tab-dot" title="发现可用新版本" />
              )}
            </button>
          ))}
        </nav>

        {/* 右侧主体内容 */}
        <div className="modal-main">
          <div className="modal-head">
            <span>{currentTabMeta.label}</span>
            <button type="button" className="icon-btn" aria-label="关闭设置" onClick={closeSettings}>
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
