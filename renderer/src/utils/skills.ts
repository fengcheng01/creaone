/**
 * Skills 列表合并、来源计数与对话可用清单过滤纯函数
 * 用于确保本机扫描后完整保留内置（builtin）、团队（team）与自定义（local）Skills
 */

import {
  isPluginError,
  type ExtensionPlugin,
  type ExtensionSkill,
  type ExtensionsData,
  type ScanSkillsResult
} from "../types/contract.ts";

export interface SkillSourceCounts {
  all: number;
  builtin: number;
  discovered: number;
  local: number;
}

/**
 * 将扫描接口返回的 discovered/project 条目与既有全量列表安全合并
 * 用于全量拉取失败时的降级保护，避免内置与自定义 Skill 丢失
 */
export function mergeScannedSkills(
  prevSkills: ExtensionSkill[],
  scannedSkills: ExtensionSkill[]
): ExtensionSkill[] {
  const scannedMap = new Map(scannedSkills.map((sk) => [sk.id, sk]));
  const result: ExtensionSkill[] = [];
  const seenIds = new Set<string>();

  for (const prev of prevSkills) {
    const updated = scannedMap.get(prev.id);
    if (updated) {
      result.push(updated);
      seenIds.add(prev.id);
    } else if (prev.source !== "discovered" && prev.source !== "project") {
      // 保留全部非扫描来源（builtin / team / local）
      result.push(prev);
      seenIds.add(prev.id);
    } else {
      // 保留此前已发现的本地条目，避免局部扫描遗漏
      result.push(prev);
      seenIds.add(prev.id);
    }
  }

  for (const item of scannedSkills) {
    if (!seenIds.has(item.id)) {
      result.push(item);
      seenIds.add(item.id);
    }
  }

  return result;
}

/**
 * 执行本机 Skill 扫描后同步刷新完整扩展列表
 * 优先重新请求 GET /api/v1/extensions 获取权威全量清单；若刷新失败则降级合并
 */
export async function refreshSkillsAfterScan(
  scanFn: () => Promise<ScanSkillsResult>,
  listExtensionsFn: () => Promise<ExtensionsData>,
  prevSkills: ExtensionSkill[]
): Promise<{
  scanResult: ScanSkillsResult;
  skills: ExtensionSkill[];
  plugins: ExtensionPlugin[] | null;
}> {
  const scanResult = await scanFn();
  try {
    const extData = await listExtensionsFn();
    return {
      scanResult,
      skills: extData.skills,
      plugins: extData.plugins
    };
  } catch {
    return {
      scanResult,
      skills: mergeScannedSkills(prevSkills, scanResult.skills),
      plugins: null
    };
  }
}

/** 统计全部/内置/本机已安装/自定义 Skill 数量 */
export function computeSkillSourceCounts(skills: ExtensionSkill[]): SkillSourceCounts {
  let builtin = 0;
  let discovered = 0;
  let local = 0;
  for (const sk of skills) {
    if (sk.source === "builtin") builtin += 1;
    else if (sk.source === "discovered" || sk.source === "project") discovered += 1;
    else if (sk.source === "local") local += 1;
  }
  return {
    all: skills.length,
    builtin,
    discovered,
    local
  };
}

/** 过滤对话区「⚡ 选择 Skill」菜单中可用的已启用 Skill */
export function filterEnabledChatSkills(
  skills: ExtensionSkill[],
  plugins: ExtensionPlugin[]
): ExtensionSkill[] {
  const pluginMap = new Map(plugins.map((p) => [p.id, p]));
  return skills.filter((s) => {
    if (!s.enabled) return false;
    if (s.pluginId) {
      const plugin = pluginMap.get(s.pluginId);
      if (plugin && (!plugin.enabled || isPluginError(plugin))) {
        return false;
      }
    }
    return true;
  });
}
