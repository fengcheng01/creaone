import assert from 'node:assert/strict';
import test from 'node:test';
import {
  externalDescendants,
  metricGroup,
  parseMetricsText,
  renderDesktopSummary,
  summarizeDesktopTrace
} from '../scripts/benchmark-desktop.mjs';
import {
  buildProcessMemoryDiagnostic,
  parsePsProcesses,
  parseWindowsProcesses,
} from '../src/shared/desktop-processes.ts';
import { formatProcessMemoryDiagnostic } from '../common/process-diagnostics.ts';

test('桌面指标按 Electron 进程类型分组', () => {
  const sample = { pid: 10 };
  assert.equal(metricGroup(sample, { pid: 10, type: 'Browser' }), 'main');
  assert.equal(metricGroup(sample, { pid: 11, type: 'Tab' }), 'renderer');
  assert.equal(metricGroup(sample, { pid: 12, type: 'GPU' }), 'gpu');
  assert.equal(metricGroup(sample, { pid: 13, type: 'Utility' }), 'utility');
  assert.equal(metricGroup(sample, { pid: 14, type: 'Zygote' }), 'other');
});

test('外部 CLI 从应用进程树中单列，Electron 辅助进程不会重复计入', () => {
  const processes = [
    { pid: 100, ppid: 1, rssKb: 10_000, name: 'CreaOne' },
    { pid: 101, ppid: 100, rssKb: 40_000, name: 'CreaOne Helper' },
    { pid: 102, ppid: 101, rssKb: 20_000, name: 'codex' },
    { pid: 103, ppid: 100, rssKb: 5_000, name: 'shell' },
    { pid: 104, ppid: 103, rssKb: 30_000, name: 'qodercli' },
    { pid: 200, ppid: 1, rssKb: 50_000, name: 'unrelated' },
  ];
  assert.deepEqual(externalDescendants(processes, [100, 101]),
    [
      { pid: 102, ppid: 101, name: 'codex', rssKb: 20_000 },
      { pid: 103, ppid: 100, name: 'shell', rssKb: 5_000 },
      { pid: 104, ppid: 103, name: 'qodercli', rssKb: 30_000 },
    ]);
});

test('渲染辅助进程短暂脱离 Electron 指标时仍不会计作外部 CLI', () => {
  const processes = [
    { pid: 100, ppid: 1, rssKb: 10_000, name: 'CreaOne' },
    { pid: 101, ppid: 100, rssKb: 90_000, name: 'CreaOne Helper (Renderer)' },
    { pid: 102, ppid: 101, rssKb: 20_000, name: 'qodercli' },
  ];
  assert.deepEqual(externalDescendants(processes, [100]), [
    { pid: 102, ppid: 101, name: 'qodercli', rssKb: 20_000 },
  ]);
});

test('按阶段汇总 Electron 峰值并把外部 CLI 单列', () => {
  const electronRows = [
    { timestamp: 1000, pid: 10, platform: 'darwin', arch: 'arm64', version: '1.2.5', metrics: [
      { pid: 10, type: 'Browser', workingSetKb: 10 * 1024 },
      { pid: 11, type: 'Tab', workingSetKb: 40 * 1024 },
      { pid: 12, type: 'GPU', workingSetKb: 5 * 1024 },
    ] },
    { timestamp: 2000, pid: 10, platform: 'darwin', arch: 'arm64', version: '1.2.5', metrics: [
      { pid: 10, type: 'Browser', workingSetKb: 60 * 1024 },
      { pid: 11, type: 'Tab', workingSetKb: 45 * 1024 },
      { pid: 12, type: 'GPU', workingSetKb: 5 * 1024 },
    ] },
    { timestamp: 2700, pid: 10, platform: 'darwin', arch: 'arm64', version: '1.2.5', metrics: [
      { pid: 10, type: 'Browser', workingSetKb: 9 * 1024 },
      { pid: 11, type: 'Tab', workingSetKb: 38 * 1024 },
      { pid: 12, type: 'GPU', workingSetKb: 5 * 1024 },
    ] },
    { timestamp: 3200, pid: 10, platform: 'darwin', arch: 'arm64', version: '1.2.5', metrics: [
      { pid: 10, type: 'Browser', workingSetKb: 8 * 1024 },
      { pid: 13, type: 'Utility', workingSetKb: 2 * 1024 },
      { pid: 12, type: 'GPU', workingSetKb: 5 * 1024 },
    ] },
    { timestamp: 5000, pid: 10, platform: 'darwin', arch: 'arm64', version: '1.2.5', metrics: [
      { pid: 10, type: 'Browser', workingSetKb: 12 * 1024 },
      { pid: 11, type: 'Tab', workingSetKb: 60 * 1024 },
      { pid: 12, type: 'GPU', workingSetKb: 6 * 1024 },
      { pid: 14, type: 'Utility', workingSetKb: 3 * 1024 },
    ] },
  ];
  const collectorRows = [
    { kind: 'phase', phase: 'idle', timestamp: 900 },
    { kind: 'process-snapshot', timestamp: 1500, external: [{ name: 'codex', rssKb: 30 * 1024 }] },
    { kind: 'phase', phase: 'tray', timestamp: 2500 },
    { kind: 'phase', phase: 'tray-released', timestamp: 3000 },
    { kind: 'process-snapshot', timestamp: 3300, external: [{ name: 'qodercli', rssKb: 10 * 1024 }] },
    { kind: 'phase', phase: 'preview', timestamp: 4500 },
    { kind: 'process-snapshot', timestamp: 5200, external: [
      { name: 'codex', rssKb: 25 * 1024 }, { name: 'qodercli', rssKb: 12 * 1024 },
    ] },
    { kind: 'phase', phase: 'closed', timestamp: 6000 },
  ];
  const summary = summarizeDesktopTrace(electronRows, collectorRows);
  const byPhase = Object.fromEntries(summary.phases.map(row => [row.phase, row]));
  assert.deepEqual(byPhase.idle.peakMiB, {
    main: 60, renderer: 45, gpu: 5, utility: 0, other: 0, electron: 110, external: 30,
  });
  assert.deepEqual(byPhase.tray.peakMiB, {
    main: 9, renderer: 38, gpu: 5, utility: 0, other: 0, electron: 52, external: 0,
  });
  assert.equal(byPhase['tray-released'].peakMiB.renderer, 0);
  assert.equal(byPhase['tray-released'].peakMiB.external, 10);
  assert.equal(byPhase.preview.peakMiB.electron, 81);
  assert.equal(byPhase.preview.peakMiB.external, 37);
  assert.equal(byPhase.closed.peakMiB.electron, 0);
  assert.equal(summary.external.codex.idle, 30);
  assert.equal(summary.external.qodercli['tray-released'], 10);
  const markdown = renderDesktopSummary(summary);
  assert.match(markdown, /\| preview \| 12 \| 60 \| 6 \| 3 \| 81 \| 37 \|/u);
  assert.match(markdown, /\| qodercli \|/u);
});

test('阶段结束后的等待时间不再计入上一阶段峰值', () => {
  const electronRows = [
    { timestamp: 1500, pid: 10, metrics: [
      { pid: 10, type: 'Browser', workingSetKb: 20 * 1024 },
      { pid: 11, type: 'Tab', workingSetKb: 40 * 1024 },
    ] },
    { timestamp: 2500, pid: 10, metrics: [
      { pid: 10, type: 'Browser', workingSetKb: 30 * 1024 },
      { pid: 11, type: 'Tab', workingSetKb: 90 * 1024 },
    ] },
    { timestamp: 4000, pid: 10, metrics: [
      { pid: 10, type: 'Browser', workingSetKb: 15 * 1024 },
      { pid: 11, type: 'Tab', workingSetKb: 35 * 1024 },
    ] },
  ];
  const collectorRows = [
    { kind: 'phase', phase: 'idle', action: 'start', timestamp: 1000 },
    { kind: 'phase', phase: 'idle', action: 'end', timestamp: 2000 },
    { kind: 'phase', phase: 'preview', action: 'start', timestamp: 3500 },
  ];
  const summary = summarizeDesktopTrace(electronRows, collectorRows);
  const byPhase = Object.fromEntries(summary.phases.map(row => [row.phase, row]));
  assert.equal(byPhase.idle.peakMiB.electron, 60);
  assert.equal(byPhase.preview.peakMiB.electron, 50);
  assert.equal(byPhase.settle, undefined);
});

test('指标文件忽略退出时可能留下的不完整末行', () => {
  assert.deepEqual(parseMetricsText('{"timestamp":1,"metrics":[]}\n{"timestamp":'), [
    { timestamp: 1, metrics: [] },
  ]);
});

test('按需进程诊断分开统计 Electron 与外部子进程，并可生成不含路径的复制文本', () => {
  const diagnostic = buildProcessMemoryDiagnostic({
    appPid: 100,
    appVersion: '1.2.5',
    platform: 'darwin',
    sampledAt: '2026-12-15T08:00:00.000Z',
    metrics: [
      { pid: 100, type: 'Browser', workingSetKb: 10_000 },
      { pid: 101, type: 'Tab', workingSetKb: 40_000 },
      { pid: 102, type: 'GPU', workingSetKb: 5_000 },
      { pid: 103, type: 'Utility', workingSetKb: 2_000 },
    ],
    processes: [
      { pid: 100, ppid: 1, rssKb: 10_000, name: 'CreaOne' },
      { pid: 101, ppid: 100, rssKb: 40_000, name: 'CreaOne Helper (Renderer)' },
      { pid: 104, ppid: 101, rssKb: 20_000, name: '/Applications/Codex/bin/codex' },
      { pid: 105, ppid: 100, rssKb: 5_000, name: 'shell' },
      { pid: 106, ppid: 105, rssKb: 30_000, name: 'qodercli' },
      { pid: 110, ppid: 105, rssKb: 7_000, name: 'java.exe' },
      { pid: 107, ppid: 100, rssKb: 1_500, name: 'ps' },
      { pid: 108, ppid: 100, rssKb: 2_500, name: 'git' },
      { pid: 109, ppid: 100, rssKb: 3_500, name: 'git-remote-https' },
      { pid: 200, ppid: 1, rssKb: 99_000, name: 'unrelated' },
    ],
    excludePids: [107],
  });
  assert.equal(diagnostic.electron.workingSetBytes, 57_000 * 1024);
  assert.equal(diagnostic.groups.main.workingSetBytes, 10_000 * 1024);
  assert.equal(diagnostic.groups.renderer.workingSetBytes, 40_000 * 1024);
  assert.equal(diagnostic.groups.gpu.workingSetBytes, 5_000 * 1024);
  assert.equal(diagnostic.groups.utility.workingSetBytes, 2_000 * 1024);
  assert.equal(diagnostic.groups.external.workingSetBytes, 62_000 * 1024);
  assert.deepEqual(diagnostic.externalByName.map(item => [item.name, item.count]), [
    ['qodercli', 1],
    ['codex', 1],
    ['java.exe', 1],
    ['shell', 1],
  ]);
  assert.ok(!diagnostic.processes.some(item => ['ps', 'git', 'git-remote-https'].includes(item.label)));
  assert.ok(!diagnostic.processes.some(item => item.pid === 200), '应用进程树之外的进程不计入');
  const text = formatProcessMemoryDiagnostic(diagnostic);
  assert.match(text, /主进程：9\.8 MiB/u);
  assert.match(text, /外部子进程：60\.5 MiB/u);
  assert.match(text, /外部子进程明细/u);
  assert.match(text, /qodercli/u);
  assert.match(text, /java\.exe/u);
  assert.doesNotMatch(text, /Applications|CreaOne Helper/u);
  assert.match(text, /各进程工作集直接相加，未扣除共享内存/u);
  assert.match(text, /不会定时轮询，也不会自动终止 Agent 进程/u);
});

test('macOS/Linux ps 与 Windows 进程表解析统一换算为 KiB', () => {
  assert.deepEqual(parsePsProcesses(
    '  100 1 10240 /Applications/CreaOne.app/Contents/MacOS/CreaOne\n' +
    '  101 100 2048 /Applications/Codex/bin/codex\n',
  ), [
    { pid: 100, ppid: 1, rssKb: 10_240, name: 'CreaOne' },
    { pid: 101, ppid: 100, rssKb: 2_048, name: 'codex' },
  ]);
  assert.deepEqual(parseWindowsProcesses(JSON.stringify({
    ProcessId: 200, ParentProcessId: 100, WorkingSetSize: 10 * 1024 * 1024, Name: 'qoder.exe',
  })), [
    { pid: 200, ppid: 100, rssKb: 10_240, name: 'qoder.exe' },
  ]);
});
