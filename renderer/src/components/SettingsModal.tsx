/**
 * 设置与扩展中心模态弹窗组件
 * 包含 5 个 Tab：插件与技能、模型与安全、标准 MCP 服务、两级记忆管理、版本与更新
 */

import React from "react";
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

const MODAL_TABS: Array<{ id: SettingsTabType; label: string; title: string }> = [
  { id: "plugins", label: "🧩 插件与技能", title: "插件与 Skill 扩展体系（内置 + 本机扫描 + 自定义）" },
  { id: "models", label: "🔑 模型与安全", title: "多模型配置、Magpie 本地路由与系统钥匙串加密" },
  { id: "harnesses", label: "🤖 Agent 引擎", title: "多 Agent 执行引擎（内置 / Claude Code / Codex / 自定义 ACP）探测与配置" },
  { id: "orchestration", label: "🧭 多 Agent 编排", title: "多 Agent 闭环流水线分工规则预设、门禁策略与 Master 协同同步" },
  { id: "mcp", label: "🔌 MCP 服务", title: "标准 MCP 客户端管理（stdio / Streamable HTTP / SSE）" },
  { id: "memory", label: "🧠 两级记忆", title: "两级记忆管理（个人全局 / 当前项目）" },
  { id: "scenes", label: "🎯 场景与行为", title: "自定义工作场景、提示词与 Agent 单轮工具步数上限" },
  { id: "project-actions", label: "🔨 验证动作", title: "项目本机 JDK 8 / Maven 验证预设与信任授权（仅存本机）" },
  { id: "about", label: "📦 版本与更新", title: "版本信息、轻量检查更新与双端首次放行指引" }
];

export const SettingsModal: React.FC = () => {
  const { settingsOpen, settingsTab, closeSettings, setSettingsTab, updateCheckResult } = useWorkbench();

  if (!settingsOpen) return null;

  const currentTabMeta = MODAL_TABS.find((t) => t.id === settingsTab) ?? MODAL_TABS[0];

  return (
    <div className="modal-backdrop" onClick={closeSettings}>
      <div className="modal-shell" onClick={(e) => e.stopPropagation()}>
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
              <span>{tab.label}</span>
              {tab.id === "about" && updateCheckResult?.hasUpdate && (
                <span className="modal-tab-dot" title="发现可用新版本" />
              )}
            </button>
          ))}
        </nav>

        {/* 右侧主体内容 */}
        <div className="modal-main">
          <div className="modal-head">
            <span>{currentTabMeta.title}</span>
            <button type="button" className="icon-btn" onClick={closeSettings}>
              ✕ 关闭
            </button>
          </div>

          <div className="modal-body">
            {settingsTab === "plugins" && <PluginsSkillsTab />}
            {settingsTab === "models" && <ModelsSecurityTab />}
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
