import type { SettingsTabType } from "../types/contract";

export interface SettingsSearchItem {
  /** 设置项名称（结果列表展示）。 */
  label: string;
  /** 所在设置分类。 */
  tab: SettingsTabType;
  /** 跳页后在内容区定位的锚点文案（须真实出现在该分类页面中）。 */
  anchor: string;
  /** 额外检索词。 */
  keywords: string;
}

/**
 * 设置项级索引：只收录真实存在的设置项，锚点文案与页面实际文案一致。
 * 没有对应设置时（如网络代理、请求超时）不虚构结果，搜索走无结果建议态。
 */
export const SETTINGS_SEARCH_ITEMS: SettingsSearchItem[] = [
  { label: "界面字号", tab: "appearance", anchor: "字号", keywords: "字体大小 字号 ui" },
  { label: "正文字体大小", tab: "appearance", anchor: "字体大小", keywords: "字体大小 字号 内容" },
  { label: "主题（浅色/深色）", tab: "appearance", anchor: "主题", keywords: "主题 深色 浅色 暗色" },
  { label: "减少动态效果", tab: "appearance", anchor: "动态效果", keywords: "动画 动效 减少动态" },
  { label: "托盘低内存模式", tab: "preferences", anchor: "托盘低内存模式", keywords: "托盘 低内存 关闭窗口 后台" },
  { label: "新会话默认引擎", tab: "preferences", anchor: "默认引擎", keywords: "默认引擎 新会话 引擎" },
  { label: "新会话审批策略", tab: "preferences", anchor: "标准审批", keywords: "审批策略 权限 完整访问 新会话" },
  { label: "电脑操作", tab: "preferences", anchor: "电脑操作", keywords: "电脑操作 截图 视觉 computer use" },
  { label: "数据库与存储", tab: "preferences", anchor: "数据库", keywords: "数据库 存储 清理 空间" },
  { label: "子代理并发上限", tab: "orchestration", anchor: "并发上限", keywords: "代理 worker 并发 子任务" },
  { label: "计划审批", tab: "orchestration", anchor: "计划审批", keywords: "审批 编排 角色池" },
  { label: "全局与对话快捷键", tab: "shortcuts", anchor: "快捷键", keywords: "快捷键 热键 唤起 冲突" },
  { label: "MCP 共享", tab: "mcp", anchor: "MCP 共享", keywords: "mcp 共享 工具服务器 连接" },
  { label: "检查更新", tab: "about", anchor: "立即检查更新", keywords: "检查更新 自动更新 下载 版本" },
  { label: "模型服务与 API Key", tab: "models", anchor: "API", keywords: "api key 密钥 供应商 模型 价格 上下文" },
  { label: "Agent 引擎管理", tab: "harnesses", anchor: "引擎", keywords: "引擎 claude codex pi acp 共享" },
  { label: "场景模板", tab: "scenes", anchor: "场景", keywords: "场景 模板 研发 排障 评审 办公" },
  { label: "两级记忆", tab: "memory", anchor: "记忆", keywords: "记忆 长期记忆 工作空间" },
  { label: "插件与技能", tab: "plugins", anchor: "插件", keywords: "插件 技能 skill 扩展" },
];

/** 按设置项名/关键词检索；多词须全部命中，名称命中优先。空查询返回空。 */
export function searchSettingsItems(query: string): SettingsSearchItem[] {
  const terms = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  if (!terms.length) return [];
  const scored: Array<{ item: SettingsSearchItem; score: number }> = [];
  for (const item of SETTINGS_SEARCH_ITEMS) {
    const label = item.label.toLowerCase();
    const haystack = `${label} ${item.keywords.toLowerCase()} ${item.anchor.toLowerCase()}`;
    if (!terms.every(term => haystack.includes(term))) continue;
    const score = terms.reduce((sum, term) => sum + (label.includes(term) ? 2 : 1), 0);
    scored.push({ item, score });
  }
  return scored.sort((a, b) => b.score - a.score).map(entry => entry.item);
}
