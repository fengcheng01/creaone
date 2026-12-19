import { createHash } from 'node:crypto';
import type { DraftPreviewFile } from '../shared/contract.ts';

/**
 * 试改送审的纯计算部分：文件归类、疑似密钥识别与预览摘要。
 * 只看内容与树对象，不改动工作树、分支或主工作区。
 */

/** 只匹配高置信度的密钥特征，避免把普通测试数据误判成密钥。 */
const secretPatterns: Array<{ name: string; pattern: RegExp }> = [
  { name: '私钥文件', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/u },
  { name: 'AWS 访问密钥', pattern: /\bAKIA[0-9A-Z]{16}\b/u },
  { name: 'OpenAI 或 Anthropic 风格密钥', pattern: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/u },
  { name: 'GitHub 令牌', pattern: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/u },
  { name: 'Slack 令牌', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/u },
  { name: 'GitLab 令牌', pattern: /\bglpat-[A-Za-z0-9_-]{16,}\b/u },
  { name: 'Google API 密钥', pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/u },
];

export const maxSecretScanBytes = 1024 * 1024;

export interface TreeEntry { mode: string; hash: string }

export type DraftOrigin = DraftPreviewFile['origin'];

/**
 * 按候选内容、基线与 Agent 原候选，把每个改动文件归入：Agent 原有、试改新增或试改修改。
 * 改动范围按相对基线的内容与执行位计算；试改文件都可以排除：新增的移出候选，修改过的换回 Agent 原版本。
 */
export function classifyDraftFiles(input: {
  current: Map<string, TreeEntry>;
  base: Map<string, TreeEntry>;
  agent: Map<string, TreeEntry> | null;
  stats: Map<string, { additions: number; deletions: number }>;
}): DraftPreviewFile[] {
  const { current, base, agent, stats } = input;
  return [...current.keys()].filter(path => {
    const was = base.get(path), now = current.get(path)!;
    return !was || was.hash !== now.hash || was.mode !== now.mode;
  }).concat([...base.keys()].filter(path => !current.has(path)))
    .sort()
    .map(path => {
      const now = current.get(path);
      const origin: DraftOrigin = !agent
        ? 'trial'
        : !now ? (agent.has(path) ? 'trial-modified' : 'agent')
          : agent.get(path)?.hash === now.hash && agent.get(path)?.mode === now.mode ? 'agent'
            : agent.has(path) || base.has(path) ? 'trial-modified' : 'trial';
      const stat = stats.get(path) ?? { additions: 0, deletions: 0 };
      return { filePath: path, additions: stat.additions, deletions: stat.deletions, origin, excludable: origin !== 'agent' };
    });
}

/** 在文本内容里查找疑似密钥；返回特征名称，没有命中时返回 null。 */
export function detectSecret(bytes: Buffer): string | null {
  if (!bytes.length || bytes.subarray(0, 8000).includes(0)) return null;
  const text = bytes.toString('utf8');
  return secretPatterns.find(item => item.pattern.test(text))?.name ?? null;
}

/** 预览摘要只覆盖会影响候选内容的事实：任务、原候选、当前内容、目标位置与自动排除项。 */
export function draftPreviewDigest(input: {
  taskId: string; agentTree: string | null; currentTree: string; target: unknown; automaticExclusions: string[];
}): string {
  return createHash('sha256').update(JSON.stringify([
    'creaone-task-draft-preview', input.taskId, input.agentTree, input.currentTree, input.target,
    [...input.automaticExclusions].sort(),
  ])).digest('hex');
}
