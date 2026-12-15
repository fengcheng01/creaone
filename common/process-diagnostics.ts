import type { ProcessMemoryDiagnostic } from '../src/shared/contract.ts';

function mib(bytes: number) {
  return (Math.max(0, bytes) / 1024 / 1024).toFixed(1) + ' MiB';
}

/** 复制给用户或开发者的诊断文本，只包含内存分组与进程名，不包含路径、提示词或密钥。 */
export function formatProcessMemoryDiagnostic(diagnostic: ProcessMemoryDiagnostic): string {
  const lines = [
    'CreaOne 进程内存诊断',
    `采样时间：${diagnostic.sampledAt}`,
    `平台：${diagnostic.platform} · 版本：${diagnostic.appVersion}`,
    '',
    `主进程：${mib(diagnostic.groups.main.workingSetBytes)}（${diagnostic.groups.main.count} 个）`,
    `界面进程：${mib(diagnostic.groups.renderer.workingSetBytes)}（${diagnostic.groups.renderer.count} 个）`,
    `GPU：${mib(diagnostic.groups.gpu.workingSetBytes)}（${diagnostic.groups.gpu.count} 个）`,
    `Utility：${mib(diagnostic.groups.utility.workingSetBytes)}（${diagnostic.groups.utility.count} 个）`,
    `其他 Electron 进程：${mib(diagnostic.groups.other.workingSetBytes)}（${diagnostic.groups.other.count} 个）`,
    `Electron 合计：${mib(diagnostic.electron.workingSetBytes)}（${diagnostic.electron.count} 个）`,
    `外部子进程：${mib(diagnostic.groups.external.workingSetBytes)}（${diagnostic.groups.external.count} 个）`,
    `全部合计：${mib(diagnostic.total.workingSetBytes)}（${diagnostic.total.count} 个）`,
  ];
  if (diagnostic.externalByName.length) {
    lines.push('', '外部子进程明细：');
    for (const item of diagnostic.externalByName) {
      lines.push(`- ${item.name}：${mib(item.workingSetBytes)}（${item.count} 个）`);
    }
  }
  if (diagnostic.warning) lines.push('', `提示：${diagnostic.warning}`);
  lines.push(
    '',
    '说明：外部子进程包含应用进程树中的 Codex、Qoder 等 Agent CLI 以及内置工具启动的 Java、Shell 等子进程。',
    '全部合计与各分组是各进程工作集直接相加，未扣除共享内存，不等同于去重后的实际物理内存占用。',
    '仅在手动采样时读取一次；不会定时轮询，也不会自动终止 Agent 进程。',
  );
  return lines.join('\n');
}
