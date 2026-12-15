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
  'mimo-code': { packageName: '@mimo-ai/cli', command: 'npm install -g @mimo-ai/cli@latest',
    note: '官方推荐原生安装脚本；若通过原生安装器安装，请按官方说明升级' },
  'gemini-cli': { packageName: '@google/gemini-cli', command: 'npm install -g @google/gemini-cli@latest' },
  // 页面显示的是 ACP 桥接版本，监测与一键更新同一 npm 包；ZCode 主程序按官方渠道升级。
  zcode: { packageName: 'acp-extension-zcode', command: 'npm install -g acp-extension-zcode@latest',
    note: '此处监测 ACP 桥接版本；ZCode 主程序请通过官方渠道升级' },
  'deepseek-harness': { packageName: '@deepseek-ai/dsh', command: 'npm install -g @deepseek-ai/dsh@latest', note: '若通过其他渠道安装，请按官方说明升级' },
  antigravity: { command: '请通过 Antigravity 官方安装器升级', note: 'Antigravity 无统一 npm 包，请按官方渠道升级' },
};

/** 从版本串中提取数字核心版本（剔除 v 前缀与预发布后缀） */
export function coreVersion(raw?: string | null): string | null {
  const match = /(\d+(?:\.\d+){0,2})/u.exec(raw ?? '');
  return match ? match[1] : null;
}

/** 比较两个 SemVer 版本号（含预发布标识），返回 -1/0/1 */
export function compareVersions(a: string, b: string): number {
  const parse = (raw: string) => {
    const clean = raw.trim().replace(/^v/iu, '').split('+')[0];
    const dash = clean.indexOf('-');
    const core = (dash >= 0 ? clean.slice(0, dash) : clean).split('.').map(part => Number.parseInt(part, 10) || 0);
    const pre = dash >= 0 ? clean.slice(dash + 1).split('.') : [];
    return { core, pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.core.length, pb.core.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa.core[i] ?? 0) - (pb.core[i] ?? 0);
    if (diff) return diff > 0 ? 1 : -1;
  }
  if (!pa.pre.length && !pb.pre.length) return 0;
  if (!pa.pre.length) return 1;
  if (!pb.pre.length) return -1;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const left = pa.pre[i];
    const right = pb.pre[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    const leftNumeric = /^\d+$/u.test(left);
    const rightNumeric = /^\d+$/u.test(right);
    if (leftNumeric && rightNumeric) {
      const diff = Number(left) - Number(right);
      if (diff) return diff > 0 ? 1 : -1;
    } else if (leftNumeric !== rightNumeric) {
      return leftNumeric ? -1 : 1;
    } else if (left !== right) {
      return left > right ? 1 : -1;
    }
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
  const specFor = (h: HarnessInfo) => upgradeSpecs[h.id] ?? (h.presetId ? upgradeSpecs[h.presetId] : undefined);
  const targets = harnesses.filter(h => h.id !== 'creaone-native' && specFor(h));
  return Promise.all(targets.map(async (h): Promise<HarnessUpgradeInfo> => {
    const spec = specFor(h) as UpgradeSpec;
    const current = coreVersion(h.version);
    const installed = /\b(\d+(?:\.\d+){0,2}(?:-[\w.-]+)?(?:\+[\w.-]+)?)/u.exec(h.version ?? '')?.[1] ?? current;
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
    else if (installed && compareVersions(latest, installed) > 0) status = 'update-available';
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
