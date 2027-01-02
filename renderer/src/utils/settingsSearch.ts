import type { SettingsTabType } from "../types/contract";

export interface SettingsSearchItem {
  /** 稳定设置项 ID：页面以 data-setting-id 挂锚点，定位不依赖文案。 */
  id: string;
  /** 设置项名称（结果列表展示）。 */
  label: string;
  /** 所在设置分类。 */
  tab: SettingsTabType;
  /** 额外检索词。 */
  keywords: string;
}

/**
 * 设置项级索引：只收录真实存在的设置项，每项以稳定 ID 对应页面 data-setting-id 锚点。
 * 没有对应设置时（如网络代理、请求超时）不虚构结果，搜索走无结果建议态。
 */
export const SETTINGS_SEARCH_ITEMS: SettingsSearchItem[] = [
  { id: "ui-font-size", label: "界面字号", tab: "appearance", keywords: "字体大小 字号 ui" },
  { id: "content-font-size", label: "正文字体大小", tab: "appearance", keywords: "字体大小 字号 内容" },
  { id: "appearance-theme", label: "主题（浅色/深色）", tab: "appearance", keywords: "主题 深色 浅色 暗色" },
  { id: "reduced-motion", label: "减少动态效果", tab: "appearance", keywords: "动画 动效 减少动态" },
  { id: "tray-low-memory", label: "托盘低内存模式", tab: "preferences", keywords: "托盘 低内存 关闭窗口 后台" },
  { id: "default-engine", label: "新会话默认引擎", tab: "preferences", keywords: "默认引擎 新会话 引擎" },
  { id: "approval-policy", label: "新会话审批策略", tab: "preferences", keywords: "审批策略 权限 完整访问 新会话" },
  { id: "computer-use", label: "电脑操作", tab: "preferences", keywords: "电脑操作 截图 视觉 computer use" },
  { id: "draft-cleanup", label: "清空输入框草稿", tab: "preferences", keywords: "高级设置 草稿 清空草稿 清空全部草稿 删除" },
  { id: "database-storage", label: "数据库与存储", tab: "preferences", keywords: "数据库 存储 清理 空间" },
  { id: "subagent-concurrency", label: "子代理并发上限", tab: "orchestration", keywords: "代理 worker 并发 子任务" },
  { id: "plan-approval", label: "计划审批", tab: "orchestration", keywords: "审批 编排 角色池" },
  { id: "shortcuts", label: "全局与对话快捷键", tab: "shortcuts", keywords: "快捷键 热键 唤起 冲突" },
  { id: "mcp-sharing", label: "MCP 共享", tab: "mcp", keywords: "mcp 共享 工具服务器 连接" },
  { id: "check-update", label: "检查更新", tab: "about", keywords: "检查更新 自动更新 下载 版本" },
  { id: "model-api-key", label: "模型服务与 API Key", tab: "models", keywords: "api key 密钥 供应商 模型 价格 上下文" },
  { id: "agent-engines", label: "Agent 引擎管理", tab: "harnesses", keywords: "引擎 claude codex pi acp 共享" },
  { id: "scene-templates", label: "场景模板", tab: "scenes", keywords: "场景 模板 研发 排障 评审 办公" },
  { id: "memory", label: "两级记忆", tab: "memory", keywords: "记忆 长期记忆 工作空间" },
  { id: "plugins-skills", label: "插件与技能", tab: "plugins", keywords: "插件 技能 skill 扩展" },
];

/** 按设置项名/关键词检索；多词须全部命中，名称命中优先。空查询返回空。 */
export function searchSettingsItems(query: string): SettingsSearchItem[] {
  const terms = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  if (!terms.length) return [];
  const scored: Array<{ item: SettingsSearchItem; score: number }> = [];
  for (const item of SETTINGS_SEARCH_ITEMS) {
    const label = item.label.toLowerCase();
    const haystack = `${label} ${item.keywords.toLowerCase()}`;
    if (!terms.every(term => haystack.includes(term))) continue;
    const score = terms.reduce((sum, term) => sum + (label.includes(term) ? 2 : 1), 0);
    scored.push({ item, score });
  }
  return scored.sort((a, b) => b.score - a.score).map(entry => entry.item);
}
