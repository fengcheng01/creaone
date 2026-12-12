/**
 * 设置与扩展中心模态弹窗组件
 */

import React, { useEffect } from "react";
import {
  Bot, Boxes, Brain, Cable, CircleHelp, FileCheck, KeyRound, Puzzle,
  ShieldCheck, SlidersHorizontal, X, type LucideIcon
} from "lucide-react";
import type { SettingsTabType } from "../types/contract";
import { useWorkbench } from "../stores/workbench";
import { PluginsSkillsTab } from "./settings/PluginsSkillsTab";
import { ModelsSecurityTab } from "./settings/ModelsSecurityTab";
import { McpServersTab } from "./settings/McpServersTab";
import { MemoryTab } from "./settings/MemoryTab";
import { ScenesConfigTab } from "./settings/ScenesConfigTab";
import { ProjectActionsTab } from "./settings/ProjectActionsTab";
import { HarnessesTab } from "./settings/HarnessesTab";
import { OrchestrationTab } from "./settings/OrchestrationTab";
import { AboutUpdateTab } from "./settings/AboutUpdateTab";

const MODAL_TABS: Array<{ id: SettingsTabType; label: string; icon: LucideIcon }> = [
  { id: "models", label: "模型服务", icon: KeyRound },
  { id: "harnesses", label: "Agent 引擎", icon: Bot },
  { id: "preferences", label: "权限与偏好", icon: ShieldCheck },
  { id: "scenes", label: "场景与行为", icon: SlidersHorizontal },
  { id: "memory", label: "两级记忆", icon: Brain },
  { id: "plugins", label: "插件与技能", icon: Puzzle },
  { id: "mcp", label: "MCP 服务", icon: Cable },
  { id: "orchestration", label: "多 Agent 编排", icon: Boxes },
  { id: "project-actions", label: "验证动作", icon: FileCheck },
  { id: "about", label: "版本与更新", icon: CircleHelp }
];

export const SettingsModal: React.FC = () => {
  const { settingsOpen, settingsTab, closeSettings, setSettingsTab, updateCheckResult } = useWorkbench();

  useEffect(() => {
    if (!settingsOpen) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing && !event.defaultPrevented &&
          document.querySelectorAll(".modal-backdrop").length === 1) closeSettings();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [settingsOpen, closeSettings]);

  if (!settingsOpen) return null;

  const currentTabMeta = MODAL_TABS.find((t) => t.id === settingsTab) ?? MODAL_TABS[0];

  return (
    <div className="modal-backdrop" onClick={closeSettings}>
      <div className="modal-shell" role="dialog" aria-modal="true" aria-label="设置" onClick={(e) => e.stopPropagation()}>
        {/* 左侧导航 Tab */}
        <nav className="modal-nav">
          <div className="modal-nav-title">CreaOne 设置中心</div>
          {MODAL_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`modal-tab ${settingsTab === tab.id ? "active" : ""}`}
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

          <div className="modal-body" key={settingsTab}>
            {settingsTab === "plugins" && <PluginsSkillsTab />}
            {(settingsTab === "models" || settingsTab === "preferences") && <ModelsSecurityTab />}
            {settingsTab === "harnesses" && <HarnessesTab />}
            {settingsTab === "orchestration" && <OrchestrationTab />}
            {settingsTab === "mcp" && <McpServersTab />}
            {settingsTab === "memory" && <MemoryTab />}
            {settingsTab === "scenes" && <ScenesConfigTab />}
            {settingsTab === "project-actions" && <ProjectActionsTab />}
            {settingsTab === "about" && <AboutUpdateTab />}
          </div>
        </div>
      </div>
    </div>
  );
};
