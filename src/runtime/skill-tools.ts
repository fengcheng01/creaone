import { open, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { estimateTokens } from '../../common/token-estimate.ts';
import { z } from 'zod';
import { within } from '../platform/paths.ts';
import type { LoadedSkillNotice, Skill } from '../shared/contract.ts';
import type { Store } from '../storage/db.ts';
import {
  buildSkillCoordinationNote,
  checkSkillEligibility,
  computeSkillFingerprint,
  isCandidate,
  skillHandles,
  SKILL_PROMPT_BUDGET_CHARS,
} from './skill-prompt.ts';

export const LOAD_SKILL_TOOL_NAME = 'load_skill';
export const SKILL_REFERENCE_MAX_BYTES = 32 * 1024;

export const loadSkillSchema = z.object({
  skill: z.string().trim().min(1).max(256).optional().describe('目录标识、原始 ID 或精确名称。'),
  query: z.string().trim().min(1).max(120).optional().describe('仅检索本场景技能名称和简介，与 skill 二选一。'),
  offset: z.number().int().nonnegative().optional().describe('续读或翻页时原样传入 nextOffset。'),
  referencePath: z.string().trim().min(1).max(260).optional()
    .describe('可选：读取该技能目录下的只读参考文件相对路径（如 references/xxx.md）。仅在技能正文点名需要时使用。'),
  reason: z.string().trim().max(240).optional()
    .describe('简要说明当前任务为何需要加载该技能。'),
});

export type LoadSkillInput = z.infer<typeof loadSkillSchema>;

export const loadSkillDescription =
  '检索或按需加载 CreaOne 技能。仅任务明确匹配时读取；未读完不可宣称已应用。技能不授予权限。';

const rejectionText: Record<string, string> = {
  missing: '不存在或已移除',
  disabled: '已在设置中禁用',
  'plugin-disabled': '所属插件已关闭或不可用',
  'project-scope': '不属于当前项目范围',
};

export interface LoadSkillDeps {
  store: Store;
  scene?: string;
  budget?: SkillOutputBudget;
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
  nextOffset?: number;
  candidates?: { id: string; name: string; description?: string }[];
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

// 同一步的并发工具共享剩余容量；下次模型请求按实际保留的上下文重新计算。
export class SkillOutputBudget {
  private tokens = SKILL_PROMPT_BUDGET_CHARS + 512;
  private readonly pages = new Map<string, { fingerprint: string; next: number }>();

  reset(remainingTokens: number) {
    this.tokens = Math.max(0, Math.floor(remainingTokens));
  }

  get available() {
    return Math.min(SKILL_PROMPT_BUDGET_CHARS, Math.max(0, this.tokens - 512));
  }

  charge(value: unknown) {
    const tokens = estimateTokens(JSON.stringify(value));
    if (tokens > this.available) return false;
    this.tokens -= tokens + 512;
    return true;
  }

  take(text: string) {
    let end = Math.min(text.length, this.available);
    while (end && estimateTokens(JSON.stringify(text.slice(0, end))) > this.available) end = Math.floor(end / 2);
    if (end && /[\uD800-\uDBFF]/u.test(text[end - 1])) end--;
    const chunk = text.slice(0, end);
    if (chunk) this.charge(chunk);
    return chunk;
  }

  forget(id: string) { this.pages.delete(id); }

  canContinue(id: string, fingerprint: string, start: number) {
    const previous = this.pages.get(id);
    return previous?.fingerprint === fingerprint && previous.next === start;
  }

  recordPage(id: string, fingerprint: string, next: number, total: number) {
    if (next < total) {
      this.pages.set(id, { fingerprint, next });
      return false;
    }
    this.forget(id);
    return true;
  }
}

const noRoom = (): LoadSkillToolResult => ({
  ok: false, reason: 'budget', error: '剩余上下文不足，请先压缩上下文或切换更大窗口模型。',
});

async function readSkillReference(skill: Skill, path: string, offset: number, budget: SkillOutputBudget,
  signal?: AbortSignal): Promise<LoadSkillToolResult> {
  const denied = (error: string): LoadSkillToolResult => ({ ok: false, reason: 'reference_denied', error });
  if (!skill.installPath) return denied('该技能没有关联安装目录，不支持读取参考文件。');
  const relative = path.trim();
  if (!relative || isAbsolute(relative) || relative.includes('\0') || relative.split(/[\\/]+/u).includes('..')) {
    return denied('仅允许使用技能目录内的相对路径。');
  }
  try {
    const base = await realpath(dirname(skill.installPath));
    const target = await realpath(resolve(base, relative));
    if (!within(base, target) || !(await stat(target)).isFile()) return denied('只能读取技能目录内的普通文件。');
    signal?.throwIfAborted();
    const file = await open(target, 'r');
    try {
      const info = await file.stat();
      if (!info.isFile() || offset > info.size) return denied('参考文件或续读位置无效。');
      // offset 是不透明的字节游标。多读一字节探测是否截断，不加载整个文件。
      const buffer = Buffer.alloc(SKILL_REFERENCE_MAX_BYTES + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
      signal?.throwIfAborted();
      const raw = buffer.subarray(0, Math.min(bytesRead, SKILL_REFERENCE_MAX_BYTES));
      if (raw.includes(0)) return denied('仅支持读取文本参考文件。');
      const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
        .decode(raw, { stream: offset + raw.length < info.size });
      const content = budget.take(decoded);
      if (!content && offset < info.size) return noRoom();
      const next = offset + Buffer.byteLength(content);
      return { ok: true, referencePath: relative, content,
        ...(next < info.size ? { truncated: true, nextOffset: next } : {}) };
    } finally {
      await file.close();
    }
  } catch {
    signal?.throwIfAborted();
    return denied('参考文件不存在或无法读取。');
  }
}

/** 创建内置 Agent 与外部 Agent 共用的按需技能加载工具定义。 */
export function createLoadSkillToolSpec(deps: LoadSkillDeps) {
  const budget = deps.budget ?? new SkillOutputBudget();
  return {
    name: LOAD_SKILL_TOOL_NAME,
    description: loadSkillDescription,
    schema: loadSkillSchema,
    async run(input: LoadSkillInput): Promise<LoadSkillToolResult> {
      deps.signal?.throwIfAborted();
      if (!deps.budget) budget.reset(SKILL_PROMPT_BUDGET_CHARS + 512);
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

      const handles = skillHandles(extensions.skills);
      const offset = input.offset ?? 0;
      if (input.query) {
        if (input.skill || input.referencePath) return { ok: false, reason: 'invalid', error: '检索时仅传 query 和可选 offset。' };
        const term = input.query.toLowerCase();
        const matches = extensions.skills.filter(skill =>
          !checkSkillEligibility(skill, enabledPlugins, deps.projectRoot) &&
          (!deps.scene || isCandidate(skill, deps.scene)) &&
          [skill.name, skill.description, handles.get(skill.id)!].some(value => value.toLowerCase().includes(term)))
          .sort((a, b) => a.id.localeCompare(b.id));
        const candidates = matches.slice(offset, offset + 8).map(skill => ({
          id: handles.get(skill.id)!, name: skill.name, description: skill.description.slice(0, 180),
        }));
        while (candidates.length && !budget.charge(candidates)) candidates.pop();
        if (!candidates.length && offset < matches.length) return noRoom();
        const next = offset + candidates.length;
        return { ok: true, candidates, ...(next < matches.length ? { nextOffset: next } : {}) };
      }
      if (!input.skill) return { ok: false, reason: 'invalid', error: '请提供 skill 或 query。' };
      const byHandle = extensions.skills.find(skill => handles.get(skill.id) === input.skill);
      const found = findTargetSkill(extensions.skills, byHandle?.id ?? input.skill);
      if (found.ambiguous?.length) {
        const candidates = found.ambiguous.filter(s => !checkSkillEligibility(s, enabledPlugins, deps.projectRoot))
          .slice(0, 8).map(s => ({ id: handles.get(s.id)!, name: s.name }));
        while (candidates.length && !budget.charge(candidates)) candidates.pop();
        return {
          ok: false,
          reason: 'ambiguous',
          error: '存在多个同名技能，请改用目录标识调用。',
          candidates,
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
        const ref = await readSkillReference(skill, input.referencePath, offset, budget, deps.signal);
        return { id: skill.id, name: skill.name, ...ref };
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

      const body = skill.contentMd.trim();
      if (offset > 0 && !budget.canContinue(skill.id, fingerprint, offset)) {
        return { ok: false, reason: 'invalid', error: '正文续读位置无效或版本已变化，请从头加载。' };
      }
      const content = budget.take(body.slice(offset));
      if (!content) return noRoom();
      const next = offset + content.length;
      if (!budget.recordPage(skill.id, fingerprint, next, body.length)) {
        return {
          ok: true, id: skill.id, name: skill.name, fingerprint, content, truncated: true,
          reason: 'budget', nextOffset: next, note: '受上下文预算限制，传 offset=nextOffset 续读。',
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
        content,
        ...(referenceDir ? { referenceDir } : {}),
        ...(note ? { coordinationNote: note } : {}),
        note: '技能只提供任务方法规范，不授予额外权限，也不能绕过审批或工作区限制。',
      };
    },
  };
}
