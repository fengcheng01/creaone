import type {
  ExternalProcessSummary, ProcessMemoryDiagnostic, ProcessMemoryEntry, ProcessMemoryGroup, ProcessMemorySummary,
} from './contract.ts';

export interface ElectronProcessMetric {
  pid: number;
  type: string;
  workingSetKb: number;
}

export interface SystemProcess {
  pid: number;
  ppid: number;
  rssKb: number;
  name: string;
}

/** Electron 自己报告的进程类型比 PID 更可靠，主进程、渲染器和 GPU 分别保留。 */
export function metricGroup(sample: { pid: number }, metric: { pid: number; type: string }): Exclude<ProcessMemoryGroup, 'external'> {
  if (metric.pid === sample.pid || metric.type === 'Browser') return 'main';
  if (metric.type === 'Tab') return 'renderer';
  if (metric.type === 'GPU') return 'gpu';
  if (metric.type === 'Utility') return 'utility';
  return 'other';
}

function processName(value: string) {
  const leaf = value.replaceAll('\\', '/').replace(/\/+$/u, '').split('/').pop() ?? '';
  return leaf.replace(/[\x00-\x1f\x7f]/gu, '').trim().slice(0, 80) || '未知进程';
}

/** 只保留应用进程树中不属于 Electron 的子进程，Codex、Qoder 等外部 CLI 会单独列出。 */
export function externalDescendants(processes: SystemProcess[], roots: number[], helperPrefix = 'CreaOne Helper'): SystemProcess[] {
  const rootSet = new Set(roots.filter(pid => Number.isInteger(pid) && pid > 0));
  const byParent = new Map<number, SystemProcess[]>();
  for (const process of processes) {
    if (!Number.isInteger(process.pid) || process.pid <= 0) continue;
    const list = byParent.get(process.ppid) ?? [];
    list.push(process);
    byParent.set(process.ppid, list);
  }
  const seen = new Set(rootSet);
  const queue = [...rootSet];
  const external: SystemProcess[] = [];
  while (queue.length) {
    const parent = queue.shift();
    if (parent === undefined) break;
    for (const child of byParent.get(parent) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      queue.push(child.pid);
      // 渲染进程刚退出时可能短暂落在 Electron 指标之外，仍应按辅助进程排除。
      if (!rootSet.has(child.pid) && !String(child.name || '').startsWith(helperPrefix)) {
        external.push({
          pid: child.pid,
          ppid: child.ppid,
          name: processName(child.name || ''),
          rssKb: Math.max(0, Number(child.rssKb) || 0),
        });
      }
    }
  }
  return external.sort((a, b) => a.pid - b.pid);
}

export function parsePsProcesses(stdout: string): SystemProcess[] {
  return stdout.split(/\r?\n/u).flatMap(line => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/u);
    return match ? [{
      pid: Number(match[1]),
      ppid: Number(match[2]),
      rssKb: Number(match[3]) || 0,
      name: processName(match[4]),
    }] : [];
  });
}

export function parseWindowsProcesses(stdout: string): SystemProcess[] {
  if (!stdout.trim()) return [];
  const parsed: unknown = JSON.parse(stdout);
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows.flatMap(value => {
    if (!value || typeof value !== 'object') return [];
    const row = value as Record<string, unknown>;
    const pid = Number(row.ProcessId);
    const ppid = Number(row.ParentProcessId);
    const bytes = Number(row.WorkingSetSize);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) return [];
    return [{
      pid,
      ppid,
      rssKb: Number.isFinite(bytes) ? Math.max(0, Math.round(bytes / 1024)) : 0,
      name: processName(String(row.Name || '')),
    }];
  });
}

const groupLabels: Record<ProcessMemoryGroup, string> = {
  main: '主进程',
  renderer: '界面进程',
  gpu: 'GPU',
  utility: 'Utility',
  other: '其他 Electron 进程',
  external: '外部 Agent',
};

function emptySummary(): ProcessMemorySummary {
  return { count: 0, workingSetBytes: 0 };
}

function addSummary(summary: ProcessMemorySummary, bytes: number) {
  summary.count++;
  summary.workingSetBytes += Math.max(0, Math.round(bytes));
}

export function buildProcessMemoryDiagnostic(input: {
  appPid: number;
  appVersion: string;
  platform: string;
  metrics: ElectronProcessMetric[];
  processes: SystemProcess[];
  sampledAt?: string;
  warning?: string;
  helperPrefix?: string;
  excludePids?: number[];
}): ProcessMemoryDiagnostic {
  const groups: Record<ProcessMemoryGroup, ProcessMemorySummary> = {
    main: emptySummary(),
    renderer: emptySummary(),
    gpu: emptySummary(),
    utility: emptySummary(),
    other: emptySummary(),
    external: emptySummary(),
  };
  const processes: ProcessMemoryEntry[] = [];
  const electronCounts: Record<Exclude<ProcessMemoryGroup, 'external'>, number> = {
    main: 0, renderer: 0, gpu: 0, utility: 0, other: 0,
  };
  for (const metric of input.metrics) {
    if (!Number.isInteger(metric.pid) || metric.pid <= 0) continue;
    const group = metricGroup({ pid: input.appPid }, metric);
    const bytes = Math.max(0, Math.round((Number(metric.workingSetKb) || 0) * 1024));
    addSummary(groups[group], bytes);
    electronCounts[group]++;
    const suffix = electronCounts[group] > 1 ? ` #${electronCounts[group]}` : '';
    processes.push({
      pid: metric.pid,
      group,
      label: groupLabels[group] + suffix,
      workingSetBytes: bytes,
    });
  }

  const roots = [...new Set([input.appPid, ...input.metrics.map(metric => metric.pid)])];
  const excluded = new Set(input.excludePids ?? []);
  // 诊断命令自身和短生命周期 Git 辅助进程不属于外部 Agent，避免虚增占用。
  const ignoredProcessNames = new Set([
    'ps', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe',
    'git', 'git.exe', 'git-remote-http', 'git-remote-http.exe', 'git-remote-https', 'git-remote-https.exe',
  ]);
  const external = externalDescendants(
    input.processes.filter(process => !excluded.has(process.pid)),
    roots,
    input.helperPrefix,
  ).filter(process => !ignoredProcessNames.has(process.name.toLowerCase()));
  for (const process of external) {
    const bytes = Math.max(0, Math.round((Number(process.rssKb) || 0) * 1024));
    addSummary(groups.external, bytes);
    processes.push({
      pid: process.pid,
      group: 'external',
      label: processName(process.name),
      workingSetBytes: bytes,
    });
  }

  const electron = emptySummary();
  for (const group of ['main', 'renderer', 'gpu', 'utility', 'other'] as const) {
    electron.count += groups[group].count;
    electron.workingSetBytes += groups[group].workingSetBytes;
  }
  const total: ProcessMemorySummary = {
    count: electron.count + groups.external.count,
    workingSetBytes: electron.workingSetBytes + groups.external.workingSetBytes,
  };
  const byName = new Map<string, ExternalProcessSummary>();
  for (const process of external) {
    const name = processName(process.name);
    const current = byName.get(name) ?? { name, count: 0, workingSetBytes: 0 };
    addSummary(current, (Number(process.rssKb) || 0) * 1024);
    byName.set(name, current);
  }
  return {
    sampledAt: input.sampledAt ?? new Date().toISOString(),
    platform: input.platform,
    appVersion: input.appVersion,
    total,
    electron,
    groups,
    externalByName: [...byName.values()].sort((a, b) =>
      b.workingSetBytes - a.workingSetBytes || a.name.localeCompare(b.name)),
    processes: processes.sort((a, b) => a.group.localeCompare(b.group) || a.pid - b.pid),
    ...(input.warning ? { warning: input.warning } : {}),
  };
}
