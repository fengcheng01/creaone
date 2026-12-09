/**
 * 外部 Agent 引擎版本更新探测。
 * 仅读取已安装版本并联网核对 npm 最新版本，给出「是否可更新」与升级命令提示，绝不自动执行安装。
 */
import type { HarnessInfo, HarnessUpgradeInfo } from '../../shared/contract.ts';

type UpgradeSpec = { packageName?: string; command: string; note?: string };

/** 各外部引擎的升级来源与命令（未知来源时标记为手动升级） */
const upgradeSpecs: Record<string, UpgradeSpec> = {
  'claude-code': { packageName: '@anthropic-ai/claude-code', command: 'npm install -g @anthropic-ai/claude-code@latest' },
  codex: { packageName: '@openai/codex', command: 'npm install -g @openai/codex@latest' },
  opencode: { packageName: 'opencode-ai', command: 'npm install -g opencode-ai@latest' },
  zcode: { packageName: 'zcode-cli', command: 'npm install -g zcode-cli@latest' },
  'deepseek-harness': { packageName: 'deepseek-harness', command: 'npm install -g deepseek-harness@latest', note: '若通过其他渠道安装，请按官方说明升级' },
  antigravity: { command: '请通过 Antigravity 官方安装器升级', note: 'Antigravity 无统一 npm 包，请按官方渠道升级' },
};

/** 从版本串中提取数字核心版本（剔除 v 前缀与预发布后缀） */
export function coreVersion(raw?: string | null): string | null {
  const match = /(\d+(?:\.\d+){0,2})/u.exec(raw ?? '');
  return match ? match[1] : null;
}

/** 比较两个数字版本号，返回 -1/0/1 */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(part => Number.parseInt(part, 10) || 0);
  const pb = b.split('.').map(part => Number.parseInt(part, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function registryUrl(packageName: string): string {
  const encoded = packageName.startsWith('@')
    ? '@' + encodeURIComponent(packageName.slice(1))
    : encodeURIComponent(packageName);
  return 'https://registry.npmjs.org/' + encoded;
}

async function fetchLatestVersion(packageName: string, signal: AbortSignal): Promise<string | null> {
  const response = await fetch(registryUrl(packageName), {
    signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) return null;
  const body = await response.json() as { 'dist-tags'?: { latest?: unknown } };
  const latest = body?.['dist-tags']?.latest;
  return typeof latest === 'string' ? latest : null;
}

/** 批量探测外部引擎的版本更新情况（跳过内置引擎与未登记来源的自定义 ACP 引擎） */
export async function checkHarnessUpdates(harnesses: HarnessInfo[], signal: AbortSignal): Promise<HarnessUpgradeInfo[]> {
  const targets = harnesses.filter(h => h.id !== 'creaone-native' && upgradeSpecs[h.id]);
  return Promise.all(targets.map(async (h): Promise<HarnessUpgradeInfo> => {
    const spec = upgradeSpecs[h.id];
    const current = coreVersion(h.version);
    let latest: string | null = null;
    if (spec.packageName) {
      try {
        latest = await fetchLatestVersion(spec.packageName, signal);
      } catch {
        latest = null;
      }
    }
    let status: HarnessUpgradeInfo['status'];
    if (!spec.packageName) status = 'manual';
    else if (!latest) status = 'unknown';
    else if (current && compareVersions(latest, current) > 0) status = 'update-available';
    else status = 'latest';
    return {
      id: h.id,
      name: h.name,
      currentVersion: current,
      latestVersion: latest,
      hasUpdate: status === 'update-available',
      packageName: spec.packageName ?? null,
      upgradeCommand: spec.command,
      status,
      ...(spec.note ? { note: spec.note } : {}),
    };
  }));
}
