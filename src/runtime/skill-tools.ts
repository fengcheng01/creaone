import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { within } from '../platform/paths.ts';
import type { LoadedSkillNotice, Skill } from '../shared/contract.ts';
import type { Store } from '../storage/db.ts';
import {
  buildSkillCoordinationNote,
  checkSkillEligibility,
  computeSkillFingerprint,
} from './skill-prompt.ts';

export const LOAD_SKILL_TOOL_NAME = 'load_skill';
export const SKILL_REFERENCE_MAX_BYTES = 32 * 1024;

export const loadSkillSchema = z.object({
  skill: z.string().trim().min(1).max(200)
    .describe('要加载的技能 ID 或精确名称（来自系统提示中的可用技能目录）。'),
  referencePath: z.string().trim().min(1).max(260).optional()
    .describe('可选：读取该技能目录下的只读参考文件相对路径（如 references/xxx.md）。仅在技能正文点名需要时使用。'),
  reason: z.string().trim().max(240).optional()
    .describe('简要说明当前任务为何需要加载该技能。'),
});

export type LoadSkillInput = z.infer<typeof loadSkillSchema>;

export const loadSkillDescription =
  '按需加载 CreaOne 技能（SKILL.md）完整说明或其目录内的只读参考文件。' +
  '仅当当前任务明确符合技能目录中某技能的适用场景时调用；普通浏览、读网页、简单命令或无关任务禁止调用。' +
  '技能只提供方法规范，不授予额外权限。';

const rejectionText: Record<string, string> = {
  missing: '不存在或已移除',
  disabled: '已在设置中禁用',
  'plugin-disabled': '所属插件已关闭或不可用',
  'project-scope': '不属于当前项目范围',
};

export interface LoadSkillDeps {
  store: Store;
  projectRoot: string | null;
  /** 本轮额外按需启用的工具组插件 ID（默认仅使用当前 ready 且 enabled 的插件）。 */
  extraEnabledPluginIds?: ReadonlySet<string>;
  /** 同一执行上下文内已加载技能指纹映射（skillId -> fingerprint），用于去重。 */
  loadedFingerprints: Map<string, string>;
  /** 同一执行上下文内已成功加载的技能对象列表，用于计算多技能协同分工说明。 */
  loadedSkills: Skill[];
  /** 技能首次在当前上下文成功加载正文时回调（仅真实成功加载触发）。 */
  onSkillLoaded?: (notice: LoadedSkillNotice) => void;
  /** 可选中止信号。 */
  signal?: AbortSignal;
}

export interface LoadSkillToolResult {
  ok: boolean;
  id?: string;
  name?: string;
  trigger?: 'on_demand';
  fingerprint?: string;
  alreadyLoaded?: boolean;
  content?: string;
  referenceDir?: string;
  referencePath?: string;
  truncated?: boolean;
  coordinationNote?: string;
  note?: string;
  reason?: string;
  error?: string;
  candidates?: { id: string; name: string }[];
}

function findTargetSkill(skills: readonly Skill[], query: string): { skill?: Skill; ambiguous?: Skill[] } {
  const byId = skills.find(item => item.id === query);
  if (byId) return { skill: byId };
  const exactName = skills.filter(item => item.name === query);
  if (exactName.length === 1) return { skill: exactName[0] };
  if (exactName.length > 1) return { ambiguous: exactName };
  const lower = query.toLowerCase();
  const ciId = skills.find(item => item.id.toLowerCase() === lower);
  if (ciId) return { skill: ciId };
  const ciName = skills.filter(item => item.name.toLowerCase() === lower);
  if (ciName.length === 1) return { skill: ciName[0] };
  if (ciName.length > 1) return { ambiguous: ciName };
  return {};
}

function readSkillReference(skill: Skill, relativePath: string): { ok: true; content: string; truncated: boolean } | { ok: false; error: string } {
  if (!skill.installPath) {
    return { ok: false, error: '该技能没有关联安装目录，不支持读取参考文件。' };
  }
  const cleanRel = relativePath.trim();
  if (!cleanRel || isAbsolute(cleanRel) || cleanRel.includes('\0') || cleanRel.split(/[\\/]+/u).includes('..')) {
    return { ok: false, error: '参考文件路径不合法：仅允许使用技能目录内的相对路径。' };
  }
  let realBase: string;
  let realTarget: string;
  try {
    realBase = realpathSync(dirname(skill.installPath));
    const candidate = resolve(realBase, cleanRel);
    if (!within(realBase, candidate)) {
      return { ok: false, error: '参考文件路径越出技能目录范围，已拒绝读取。' };
    }
    const stat = lstatSync(candidate);
    if (stat.isSymbolicLink()) {
      const resolvedLink = realpathSync(candidate);
      if (!within(realBase, resolvedLink)) {
        return { ok: false, error: '参考文件符号链接指向技能目录之外，已拒绝读取。' };
      }
      realTarget = resolvedLink;
    } else {
      realTarget = realpathSync(candidate);
    }
    if (!within(realBase, realTarget)) {
      return { ok: false, error: '参考文件路径越出技能目录范围，已拒绝读取。' };
    }
    const targetStat = lstatSync(realTarget);
    if (!targetStat.isFile()) {
      return { ok: false, error: '指定参考路径不是普通文件，已拒绝读取。' };
    }
  } catch {
    return { ok: false, error: `参考文件不存在或无法读取：${cleanRel}` };
  }
  const raw = readFileSync(realTarget);
  if (raw.subarray(0, 512).includes(0)) {
    return { ok: false, error: '参考文件为二进制内容，仅支持读取文本参考文件。' };
  }
  const truncated = raw.byteLength > SKILL_REFERENCE_MAX_BYTES;
  const content = (truncated ? raw.subarray(0, SKILL_REFERENCE_MAX_BYTES) : raw).toString('utf8');
  return { ok: true, content, truncated };
}

/** 创建内置 Agent 与外部 Agent 共用的按需技能加载工具定义。 */
export function createLoadSkillToolSpec(deps: LoadSkillDeps) {
  return {
    name: LOAD_SKILL_TOOL_NAME,
    description: loadSkillDescription,
    schema: loadSkillSchema,
    async run(input: LoadSkillInput): Promise<LoadSkillToolResult> {
      deps.signal?.throwIfAborted();
      const extensions = deps.store.extensions();
      const readyPlugins = new Set(
        extensions.plugins
          .filter(plugin => plugin.status === 'ready')
          .map(plugin => plugin.id),
      );
      const enabledPlugins = new Set(
        extensions.plugins
          .filter(plugin => plugin.enabled && plugin.status === 'ready')
          .map(plugin => plugin.id),
      );
      // 仅允许当前仍存在且状态为 ready 的本轮显式按需工具组并入；运行中被关闭/卸载的常规插件立即拒绝。
      if (deps.extraEnabledPluginIds) {
        for (const id of deps.extraEnabledPluginIds) {
          if (readyPlugins.has(id)) enabledPlugins.add(id);
        }
      }

      const found = findTargetSkill(extensions.skills, input.skill);
      if (found.ambiguous?.length) {
        return {
          ok: false,
          reason: 'ambiguous',
          error: `存在多个同名技能，请改用精确 ID 调用：${found.ambiguous.map(s => `${s.name} (${s.id})`).join('、')}`,
          candidates: found.ambiguous.map(s => ({ id: s.id, name: s.name })),
        };
      }
      const skill = found.skill;
      if (!skill) {
        return {
          ok: false,
          reason: 'missing',
          error: `未找到技能「${input.skill}」：${rejectionText.missing}。`,
        };
      }
      const eligibilityReason = checkSkillEligibility(skill, enabledPlugins, deps.projectRoot);
      if (eligibilityReason) {
        return {
          ok: false,
          id: skill.id,
          name: skill.name,
          reason: eligibilityReason,
          error: `技能「${skill.name}」不可用：${rejectionText[eligibilityReason]}。`,
        };
      }

      // 读取同目录只读参考文件（要求该技能先合法可用，不绕过权限或目录边界）。
      if (input.referencePath) {
        const ref = readSkillReference(skill, input.referencePath);
        if (!ref.ok) {
          return { ok: false, id: skill.id, name: skill.name, reason: 'reference_denied', error: ref.error };
        }
        return {
          ok: true,
          id: skill.id,
          name: skill.name,
          referencePath: input.referencePath,
          content: ref.content,
          ...(ref.truncated ? { truncated: true } : {}),
        };
      }

      const fingerprint = computeSkillFingerprint(skill);
      if (deps.loadedFingerprints.get(skill.id) === fingerprint) {
        return {
          ok: true,
          id: skill.id,
          name: skill.name,
          trigger: 'on_demand',
          fingerprint,
          alreadyLoaded: true,
          note: '该技能当前版本已在本上下文加载，请直接遵循已有说明，无需重复加载。',
        };
      }

      deps.loadedFingerprints.set(skill.id, fingerprint);
      const existingIdx = deps.loadedSkills.findIndex(item => item.id === skill.id);
      if (existingIdx >= 0) deps.loadedSkills[existingIdx] = skill;
      else deps.loadedSkills.push(skill);

      const note = buildSkillCoordinationNote(deps.loadedSkills);
      const referenceDir = skill.installPath ? dirname(skill.installPath) : undefined;
      deps.onSkillLoaded?.({
        id: skill.id,
        name: skill.name,
        trigger: 'on_demand',
        status: 'invoked',
        fingerprint,
        ...(input.reason ? { reason: input.reason } : {}),
      });

      return {
        ok: true,
        id: skill.id,
        name: skill.name,
        trigger: 'on_demand',
        fingerprint,
        content: skill.contentMd.trim(),
        ...(referenceDir ? { referenceDir } : {}),
        ...(note ? { coordinationNote: note } : {}),
        note: '技能只提供任务方法规范，不授予额外权限，也不能绕过审批或工作区限制。',
      };
    },
  };
}
