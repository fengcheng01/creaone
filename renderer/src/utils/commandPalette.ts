/**
 * 全局命令中枢（⌘⇧P / Ctrl+Shift+P）纯数据构建、检索与设置生效模式映射。
 * 保持纯函数设计，无 DOM 依赖，便于单元测试直接校验。
 */
import type { Session, SettingsTabType } from "../types/contract";
import { SETTINGS_SEARCH_ITEMS } from "./settingsSearch.ts";

export type CommandPaletteGroup = "快捷操作" | "视图" | "会话" | "设置直达";

export interface CommandPaletteEntry {
  id: string;
  group: CommandPaletteGroup;
  label: string;
  subtitle?: string;
  shortcut?: string;
  keywords: string;
  /** 排序权重，越高越靠前（例如待审批或置顶操作） */
  priority?: number;
  kind: "view" | "action" | "session" | "setting";
  targetId: string;
  settingTab?: SettingsTabType;
}

export interface SettingsSaveModeMeta {
  mode: "instant" | "explicit";
  label: string;
}

/**
 * 全站 11 个设置分类的生效模式声明：
 * - instant：开关/选择立即生效
 * - explicit：含表单编辑，修改后需点击保存或应用
 */
export const SETTINGS_SAVE_MODE: Record<SettingsTabType, SettingsSaveModeMeta> = {
  models: { mode: "explicit", label: "修改需点击保存" },
  harnesses: { mode: "explicit", label: "修改需点击保存" },
  preferences: { mode: "instant", label: "偏好即时生效" },
  appearance: { mode: "instant", label: "外观即时生效" },
  shortcuts: { mode: "explicit", label: "录制后显式保存" },
  scenes: { mode: "explicit", label: "修改需点击保存" },
  memory: { mode: "explicit", label: "修改需点击保存" },
  plugins: { mode: "instant", label: "开关即时生效" },
  mcp: { mode: "explicit", label: "修改需点击保存" },
  orchestration: { mode: "explicit", label: "修改需点击保存" },
  about: { mode: "instant", label: "状态实时同步" },
};

export function resolveSettingsSaveMode(tab: SettingsTabType): SettingsSaveModeMeta {
  return SETTINGS_SAVE_MODE[tab];
}

const SETTINGS_TAB_LABELS: Record<SettingsTabType, string> = {
  models: "模型服务",
  harnesses: "Agent 引擎",
  preferences: "权限与偏好",
  appearance: "外观与字体",
  shortcuts: "快捷键",
  scenes: "场景与行为",
  memory: "两级记忆",
  plugins: "插件与技能",
  mcp: "MCP 服务",
  orchestration: "多 Agent 编排",
  about: "版本与更新",
};

export interface BuildCommandPaletteOptions {
  sessions: Session[];
  osStyle: "mac" | "win";
  theme: "light" | "dark";
  rightCollapsed: boolean;
  pendingSessionIds?: ReadonlySet<string>;
}

/** 构建全局命令中枢完整候选条目（视图 / 快捷操作 / 最近会话 / 设置项直达） */
export function buildCommandPaletteEntries(options: BuildCommandPaletteOptions): CommandPaletteEntry[] {
  const { sessions, osStyle, theme, rightCollapsed, pendingSessionIds } = options;
  const mod = osStyle === "mac" ? "⌘" : "Ctrl+";

  const entries: CommandPaletteEntry[] = [
    {
      id: "action:new-session",
      group: "快捷操作",
      label: "新建对话",
      shortcut: `${mod}N`,
      keywords: "new chat session create 新建 创建 对话 会话",
      priority: 100,
      kind: "action",
      targetId: "new-session",
    },
    {
      id: "action:toggle-theme",
      group: "快捷操作",
      label: theme === "light" ? "切换到深色石墨主题" : "切换到浅色纸面主题",
      keywords: "theme dark light 主题 浅色 深色 暗色 石墨",
      priority: 90,
      kind: "action",
      targetId: "toggle-theme",
    },
    {
      id: "action:toggle-right-panel",
      group: "快捷操作",
      label: rightCollapsed ? "展开右侧工作面板" : "收起右侧工作面板",
      keywords: "panel overview diff right 面板 概览 变更 产物 右栏",
      priority: 85,
      kind: "action",
      targetId: "toggle-right-panel",
    },
    {
      id: "view:chat",
      group: "视图",
      label: "对话工作台",
      subtitle: "主工作区",
      keywords: "chat workbench 对话 工作台",
      priority: 80,
      kind: "view",
      targetId: "chat",
    },
    {
      id: "view:tasks",
      group: "视图",
      label: "任务中心",
      subtitle: "清单 / 最近 / 历史趋势",
      keywords: "tasks history queue 任务 清单 历史 趋势 队列",
      priority: 75,
      kind: "view",
      targetId: "tasks",
    },
    {
      id: "view:assistant",
      group: "视图",
      label: "个人助手（我的 Bot）",
      subtitle: "话题 / 记忆 / 提醒 / 草案",
      keywords: "assistant bot memory watch 个人助手 记忆 提醒 草案",
      priority: 70,
      kind: "view",
      targetId: "assistant",
    },
    {
      id: "view:orchestrator",
      group: "视图",
      label: "固定编排工作台",
      subtitle: "角色池与运行诊断",
      keywords: "studio orchestrator workflow 编排 诊断 角色池",
      priority: 65,
      kind: "view",
      targetId: "orchestrator",
    },
    {
      id: "view:dag",
      group: "视图",
      label: "自由流程 DAG 画布",
      subtitle: "节点连线与预检门禁",
      keywords: "dag flow graph 自由流程 画布 连线 预检",
      priority: 60,
      kind: "view",
      targetId: "dag",
    },
  ];

  // 最近会话（待审批或有未处理状态的会话优先）
  const recentSessions = sessions
    .filter((s) => !s.assistantTopicKind)
    .slice()
    .sort((a, b) => {
      const pa = pendingSessionIds?.has(a.id) ? 1 : 0;
      const pb = pendingSessionIds?.has(b.id) ? 1 : 0;
      if (pa !== pb) return pb - pa;
      return String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? ""));
    })
    .slice(0, 12);

  for (const session of recentSessions) {
    const isPending = Boolean(pendingSessionIds?.has(session.id));
    entries.push({
      id: `session:${session.id}`,
      group: "会话",
      label: session.title || "未命名会话",
      subtitle: isPending ? "待审批" : "切换会话",
      keywords: `session 会话 ${session.title ?? ""} ${isPending ? "待审批 阻塞" : ""}`,
      priority: isPending ? 95 : 40,
      kind: "session",
      targetId: session.id,
    });
  }

  // 直接复用 settingsSearch.ts 的权威设置项索引
  for (const item of SETTINGS_SEARCH_ITEMS) {
    const tabLabel = SETTINGS_TAB_LABELS[item.tab];
    entries.push({
      id: `setting:${item.id}`,
      group: "设置直达",
      label: item.label,
      subtitle: tabLabel,
      keywords: `${item.keywords} ${tabLabel} 设置`,
      priority: 30,
      kind: "setting",
      targetId: item.id,
      settingTab: item.tab,
    });
  }

  return entries;
}

/**
 * 多词模糊筛选：
 * - 空查询时返回快捷操作、视图与前 5 条最近会话（避免一次性铺满长列表）；
 * - 非空查询时要求所有词全部命中，名称命中权重高于关键词命中。
 */
export function filterCommandPaletteEntries(
  entries: CommandPaletteEntry[],
  query: string,
): CommandPaletteEntry[] {
  const terms = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  if (!terms.length) {
    const quick = entries.filter((e) => e.group === "快捷操作" || e.group === "视图");
    const sessions = entries.filter((e) => e.group === "会话").slice(0, 5);
    return [...quick, ...sessions];
  }

  const scored: Array<{ entry: CommandPaletteEntry; score: number }> = [];
  for (const entry of entries) {
    const label = entry.label.toLowerCase();
    const haystack = `${label} ${(entry.subtitle ?? "").toLowerCase()} ${entry.keywords.toLowerCase()} ${entry.group}`;
    if (!terms.every((term) => haystack.includes(term))) continue;
    const matchScore = terms.reduce(
      (sum, term) => sum + (label.includes(term) ? 3 : 1),
      0,
    );
    scored.push({ entry, score: matchScore * 100 + (entry.priority ?? 0) });
  }
  return scored
    .sort((a, b) => b.score - a.score)
    .map((item) => item.entry)
    .slice(0, 24);
}
