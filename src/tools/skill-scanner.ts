import { createHash } from 'node:crypto';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { parse } from 'yaml';
import { within } from '../platform/paths.ts';
import type { DiscoveredSkill, Scene } from '../shared/contract.ts';

const userDirectories = [
  '.creaone/skills', '.agents/skills', '.gemini/antigravity/builtin/skills',
  '.gemini/config/skills', '.claude/skills', '.codex/skills',
];
const maxSkillBytes = 1_000_000;

function inferScene(text: string): Scene {
  if (/triage|debug|troubleshoot|排查|调试|诊断/iu.test(text)) return 'triage';
  if (/review|audit|评审|审查|审核/iu.test(text)) return 'review';
  if (/office|document|spreadsheet|presentation|word|excel|report|办公|文档|报告|表格/iu.test(text)) return 'office';
  return 'coding';
}

async function readSkill(file: string, source: DiscoveredSkill['source']): Promise<DiscoveredSkill | undefined> {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > maxSkillBytes) return;
    const markdown = (await readFile(file, 'utf8')).replace(/^\uFEFF/u, '');
    if (markdown.length > maxSkillBytes) return;
    const frontmatter = /^---[\t ]*\r?\n([\s\S]*?)^---[\t ]*(?:\r?\n|$)/mu.exec(markdown);
    if (markdown.startsWith('---') && /^---[\t ]*(?:\r?\n|$)/u.test(markdown) && frontmatter?.index !== 0) return;
    const metadata: unknown = frontmatter?.index === 0 && frontmatter[1].trim() ? parse(frontmatter[1], { maxAliasCount: 0 }) : {};
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return;
    const { name, description, scene } = metadata as Record<string, unknown>;
    if ([name, description, scene].some(value => value !== undefined && typeof value !== 'string')) return;
    const title = (typeof name === 'string' && name.trim() || basename(dirname(file))).slice(0, 256);
    const summary = (typeof description === 'string' ? description.trim() : '').slice(0, 4096);
    const contentMd = (frontmatter?.index === 0 ? markdown.slice(frontmatter[0].length) : markdown).trim();
    if (!contentMd) return;
    const identity = process.platform === 'win32' ? file.toLowerCase() : file;
    return {
      id: 'skill-' + createHash('sha256').update(identity).digest('hex'), source, name: title,
      description: summary, installPath: file, contentMd,
      scene: scene === 'coding' || scene === 'triage' || scene === 'review' || scene === 'office'
        ? scene : inferScene(title + ' ' + summary),
    };
  } catch {
    // 单个技能文件不可读或格式有误时继续扫描。
  }
}

export async function scanSkills(workspaceRoots: string[], signal: AbortSignal,
  { maxSkills = 500, maxDirectories = 2_000 }: { maxSkills?: number; maxDirectories?: number } = {}): Promise<DiscoveredSkill[]> {
  const override = process.env.CREAONE_SKILL_DIRS;
  const directories = override !== undefined
    ? (delimiter === ';' ? override.split(';') : override.split(/[;:]/u)).map(path => path.trim()).filter(Boolean)
    : userDirectories.map(path => join(homedir(), path));
  const found = new Map<string, DiscoveredSkill>();
  // 扫描规模封顶：技能数量与遍历的目录数都有上限，超大目录不会拖慢启动或切换工作空间。
  // 目录与条目均按名称排序后扫描，触顶时保留的是稳定的前一部分。目录预算只拦继续下探，
  // 已计入的目录仍读完自身条目。
  let scanned = 0;
  const exhausted = () => found.size >= maxSkills || scanned >= maxDirectories;

  async function walk(dir: string, depth: number, project?: string) {
    signal.throwIfAborted();
    if (exhausted()) return;
    scanned++;
    const path = await realpath(dir).catch(() => null);
    if (!path || (project && !within(project, path))) return;
    const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      signal.throwIfAborted();
      if (found.size >= maxSkills) break;
      const child = join(path, entry.name);
      if (entry.name === 'SKILL.md') {
        const file = await realpath(child).catch(() => null);
        if (!file || (project && !within(project, file))) continue;
        const skill = await readSkill(file, project ? 'project' : 'discovered');
        if (skill && !found.has(skill.id)) found.set(skill.id, skill);
      } else if (depth < 2 && (entry.isDirectory() || entry.isSymbolicLink())) {
        await walk(child, depth + 1, project);
      }
    }
  }

  for (const dir of directories) await walk(resolve(dir), 0);
  if (override === undefined) {
    for (const root of workspaceRoots) {
      const canonicalRoot = await realpath(root).catch(() => null);
      if (!canonicalRoot) continue;
      for (const dir of userDirectories.slice(0, 2)) await walk(join(canonicalRoot, dir), 0, canonicalRoot);
    }
  }
  return [...found.values()];
}
