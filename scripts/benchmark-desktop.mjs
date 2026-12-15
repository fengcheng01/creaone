import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const SAMPLE_MS = 500;
const PROCESS_SAMPLE_MS = 1000;

const defaults = {
  idleSeconds: 30,
  traySeconds: 300,
  previewSeconds: 60,
  closedSeconds: 60,
  settleSeconds: 20,
  releaseGraceSeconds: 30,
};

export function parseMetricsText(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') rows.push(parsed);
    } catch {
      // 应用退出时可能留下半行，汇总忽略无法解析的最后一行。
    }
  }
  return rows;
}

/** Electron 自己报告的进程类型比 PID 更可靠，主进程、渲染器和 GPU 分别保留。 */
export function metricGroup(sample, metric) {
  if (metric.pid === sample.pid || metric.type === 'Browser') return 'main';
  if (metric.type === 'Tab') return 'renderer';
  if (metric.type === 'GPU') return 'gpu';
  if (metric.type === 'Utility') return 'utility';
  return 'other';
}

/** 只保留应用进程树中不属于 Electron 的子进程，Codex、Qoder 等外部 CLI 会单独列出。 */
export function externalDescendants(processes, roots, helperPrefix = 'CreaOne Helper') {
  const rootSet = new Set(roots.filter(pid => Number.isInteger(pid) && pid > 0));
  const byParent = new Map();
  const byPid = new Map();
  for (const process of processes) {
    if (!Number.isInteger(process.pid) || process.pid <= 0) continue;
    byPid.set(process.pid, process);
    const list = byParent.get(process.ppid) ?? [];
    list.push(process);
    byParent.set(process.ppid, list);
  }
  const seen = new Set(rootSet);
  const queue = [...rootSet];
  const external = [];
  while (queue.length) {
    const parent = queue.shift();
    for (const child of byParent.get(parent) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      queue.push(child.pid);
      // 渲染进程刚退出时可能短暂落在 Electron 指标之外，仍应按辅助进程排除。
      if (!rootSet.has(child.pid) && !String(child.name || '').startsWith(helperPrefix)) {
        external.push({
          pid: child.pid,
          ppid: child.ppid,
          name: child.name || basename(child.command || '未知进程'),
          rssKb: Math.max(0, Number(child.rssKb) || 0),
        });
      }
    }
  }
  return external.sort((a, b) => a.pid - b.pid);
}

function phaseRows(collectorRows, kind) {
  return collectorRows.filter(row => row.kind === kind && typeof row.timestamp === 'number')
    .sort((a, b) => a.timestamp - b.timestamp);
}

function phaseAt(phases, timestamp) {
  let phase = null;
  for (const marker of phases) {
    if (marker.timestamp > timestamp) break;
    if (marker.action === 'end') {
      if (marker.phase === phase) phase = null;
    } else {
      phase = marker.phase;
    }
  }
  return phase;
}

function peakByPhase(samples, phases, pick) {
  const result = new Map();
  for (const sample of samples) {
    const phase = phaseAt(phases, sample.timestamp);
    if (!phase) continue;
    const values = pick(sample) ?? [];
    const current = result.get(phase) ?? { peak: 0, samples: 0, observed: false };
    current.samples++;
    if (values.length) {
      current.observed = true;
      current.peak = Math.max(current.peak, values.reduce((sum, value) => sum + value, 0));
    }
    result.set(phase, current);
  }
  return result;
}

function metricValues(sample, group) {
  return (sample.metrics ?? []).filter(metric => metricGroup(sample, metric) === group)
    .map(metric => Number(metric.workingSetKb) || 0);
}

function externalValues(sample, name) {
  const processes = sample.external ?? [];
  const selected = name === '全部外部进程'
    ? processes
    : processes.filter(process => process.name === name);
  return selected.map(process => Number(process.rssKb) || 0);
}

function roundMiB(kb) {
  return +(kb / 1024).toFixed(1);
}

/** 把 500 ms Electron 指标和 1 s 子进程快照合成为便于对比的阶段表。 */
export function summarizeDesktopTrace(electronRows, collectorRows) {
  const electronSamples = electronRows.filter(row => Array.isArray(row.metrics) && typeof row.timestamp === 'number')
    .sort((a, b) => a.timestamp - b.timestamp);
  const externalSamples = collectorRows.filter(row => row.kind === 'process-snapshot' &&
    Array.isArray(row.external) && typeof row.timestamp === 'number')
    .sort((a, b) => a.timestamp - b.timestamp);
  const phases = phaseRows(collectorRows, 'phase');
  const groups = {};
  for (const name of ['main', 'renderer', 'gpu', 'utility', 'other']) {
    groups[name] = peakByPhase(electronSamples, phases, sample => metricValues(sample, name));
  }
  const totalElectron = peakByPhase(electronSamples, phases, sample => (sample.metrics ?? [])
    .map(metric => Number(metric.workingSetKb) || 0));

  const externalNames = new Set(['全部外部进程']);
  for (const sample of externalSamples) {
    for (const process of sample.external ?? []) {
      if (typeof process.name === 'string' && process.name) externalNames.add(process.name);
    }
  }
  const external = {};
  for (const name of [...externalNames].sort()) {
    external[name] = peakByPhase(externalSamples, phases, sample => externalValues(sample, name));
  }

  const phaseNames = [...new Set([
    ...phases.map(marker => marker.phase),
    ...[...totalElectron.keys()],
    ...externalSamples.map(sample => phaseAt(phases, sample.timestamp)).filter(Boolean),
  ])];
  const order = ['idle', 'tray', 'tray-released', 'preview', 'closed'];
  phaseNames.sort((a, b) => {
    const ai = order.indexOf(a), bi = order.indexOf(b);
    return (ai < 0 ? 999 : ai) - (bi < 0 ? 999 : bi) || a.localeCompare(b);
  });

  const firstElectron = electronSamples[0];
  const result = {
    generatedAt: new Date().toISOString(),
    environment: {
      platform: firstElectron?.platform ?? process.platform,
      arch: firstElectron?.arch ?? process.arch,
      appVersion: firstElectron?.version ?? '未知',
      electronSamples: electronSamples.length,
      processSamples: externalSamples.length,
    },
    phases: [],
    external: {},
  };
  const allExternalName = '全部外部进程';
  for (const phase of phaseNames) {
    const entry = external[allExternalName]?.get(phase);
    result.phases.push({
      phase,
      electronSamples: totalElectron.get(phase)?.samples ?? 0,
      processSamples: externalSamples.filter(sample =>
        phaseAt(phases, sample.timestamp) === phase).length,
      peakMiB: {
        main: roundMiB(groups.main.get(phase)?.peak ?? 0),
        renderer: roundMiB(groups.renderer.get(phase)?.peak ?? 0),
        gpu: roundMiB(groups.gpu.get(phase)?.peak ?? 0),
        utility: roundMiB(groups.utility.get(phase)?.peak ?? 0),
        other: roundMiB(groups.other.get(phase)?.peak ?? 0),
        electron: roundMiB(totalElectron.get(phase)?.peak ?? 0),
        external: roundMiB(entry?.peak ?? 0),
      },
    });
  }
  for (const name of Object.keys(external)) {
    result.external[name] = Object.fromEntries(
      [...external[name]].map(([phase, value]) => [phase, roundMiB(value.peak)])
    );
  }
  return result;
}

export function renderDesktopSummary(summary) {
  const lines = [
    '# CreaOne 桌面性能基线',
    '',
    `- 平台：${summary.environment.platform} ${summary.environment.arch}`,
    `- 应用版本：${summary.environment.appVersion}`,
    `- Electron 采样：${summary.environment.electronSamples} 次；子进程采样：${summary.environment.processSamples} 次`,
    '',
    '单位：MiB（工作集峰值）。Electron 一栏不包含外部 Codex/Qoder 等 CLI。',
    '',
    '| 阶段 | 主进程 | 渲染进程 | GPU | Utility | Electron 合计 | 外部 CLI |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const phase of summary.phases) {
    const peak = phase.peakMiB;
    lines.push(`| ${phase.phase} | ${peak.main} | ${peak.renderer} | ${peak.gpu} | ` +
      `${peak.utility} | ${peak.electron} | ${peak.external} |`);
  }
  lines.push('', '## 外部进程峰值', '');
  const names = Object.keys(summary.external).filter(name => name !== '全部外部进程' &&
    Object.values(summary.external[name]).some(value => value > 0));
  if (!names.length) {
    lines.push('本次采样未发现应用进程树内的外部 CLI。');
  } else {
    lines.push('| 可执行文件 | ' + summary.phases.map(phase => phase.phase).join(' | ') + ' |');
    lines.push('| --- | ' + summary.phases.map(() => '---:').join(' | ') + ' |');
    for (const name of names) {
      lines.push(`| ${name} | ` + summary.phases
        .map(phase => summary.external[name]?.[phase.phase] ?? 0).join(' | ') + ' |');
    }
  }
  lines.push('', '说明：渲染进程在 `tray` 阶段结束后释放时进入 `tray-released` 阶段。' +
    '退出应用后只由操作系统进程表记录可能残留的进程，Electron 自身不再采样。');
  return lines.join('\n');
}

function parseArgs(argv) {
  const options = { ...defaults, app: undefined, output: undefined, help: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    const match = arg.match(/^--([a-z-]+)(?:=(.*))?$/u);
    if (!match) throw new Error('无法识别的参数：' + arg);
    const [, key, inline] = match;
    const value = inline ?? argv[++index];
    if (value === undefined) throw new Error('参数缺少值：--' + key);
    if (key === 'app') options.app = value;
    else if (key === 'output') options.output = value;
    else if (key === 'idle-seconds') options.idleSeconds = Number(value);
    else if (key === 'tray-seconds') options.traySeconds = Number(value);
    else if (key === 'preview-seconds') options.previewSeconds = Number(value);
    else if (key === 'closed-seconds') options.closedSeconds = Number(value);
    else if (key === 'settle-seconds') options.settleSeconds = Number(value);
    else if (key === 'release-grace-seconds') options.releaseGraceSeconds = Number(value);
    else throw new Error('未知参数：--' + key);
  }
  for (const key of ['idleSeconds', 'traySeconds', 'previewSeconds', 'closedSeconds',
    'settleSeconds', 'releaseGraceSeconds']) {
    if (!Number.isFinite(options[key]) || options[key] < 0 || options[key] > 3600) {
      throw new Error(key + ' 必须在 0–3600 秒之间');
    }
  }
  return options;
}

function helpText() {
  return `CreaOne 桌面性能基线采集

用法：
  node scripts/benchmark-desktop.mjs --app <CreaOne 可执行文件或 .app> [--output 目录]

默认时间：
  --settle-seconds 20     冷启动后等待界面稳定
  --idle-seconds 30       空闲工作台采样
  --tray-seconds 300      隐藏到托盘并等待界面释放（默认低内存延迟 5 分钟）
  --preview-seconds 60    打开四份大日志或 Diff 后的峰值采样
  --closed-seconds 60     完全退出应用后的残留观察

开始前请在应用设置中开启“托盘低内存”并把延迟设为 5 分钟（300 秒），
准备好四份较大的日志或 Diff。脚本会在每个阶段提示操作，并按 Enter 继续。`;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function listProcesses() {
  if (process.platform === 'win32') {
    const { stdout } = await execFileAsync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,Name | ConvertTo-Json -Compress'
    ], { maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    const parsed = stdout.trim() ? JSON.parse(stdout) : [];
    return (Array.isArray(parsed) ? parsed : [parsed]).map(row => ({
      pid: Number(row.ProcessId),
      ppid: Number(row.ParentProcessId),
      rssKb: Number(row.WorkingSetSize) || 0,
      name: String(row.Name || ''),
    }));
  }
  const { stdout } = await execFileAsync('ps', ['-axo', 'pid=,ppid=,rss=,comm='], {
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout.split('\n').flatMap(line => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/u);
    return match ? [{
      pid: Number(match[1]),
      ppid: Number(match[2]),
      rssKb: Number(match[3]) || 0,
      name: basename(match[4]),
    }] : [];
  });
}

function appendJsonLine(file, value) {
  writeFileSync(file, JSON.stringify(value) + '\n', { flag: 'a', encoding: 'utf8' });
}

function latestElectron(file) {
  if (!existsSync(file)) return undefined;
  const rows = parseMetricsText(readFileSync(file, 'utf8'));
  return rows.at(-1);
}

function resolveExecutable(target) {
  const full = resolve(target);
  if (process.platform === 'darwin' && full.endsWith('.app')) {
    const plist = join(full, 'Contents', 'Info.plist');
    const named = execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleExecutable', 'raw', plist], {
      encoding: 'utf8',
    }).trim();
    return join(full, 'Contents', 'MacOS', named);
  }
  return full;
}

async function prompt(prefix) {
  if (!process.stdin.isTTY) {
    throw new Error('该采集流程需要交互终端，每个阶段完成后按 Enter 继续');
  }
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  try {
    await readline.question(prefix + '（按 Enter 继续）');
  } finally {
    readline.close();
  }
}

async function collect(options) {
  const output = resolve(options.output ?? join(process.cwd(), 'desktop-baseline'));
  const electronFile = join(output, 'electron-metrics.ndjson');
  const collectorFile = join(output, 'collector.ndjson');
  const executable = resolveExecutable(options.app);
  if (!existsSync(executable)) throw new Error('找不到应用可执行文件：' + executable);
  mkdirSync(output, { recursive: true });
  if (existsSync(electronFile) || existsSync(collectorFile)) {
    throw new Error('输出目录已有采样文件，请换一个新目录或先移走旧结果：' + output);
  }
  mkdirSync(join(output, 'home'), { recursive: true });
  mkdirSync(join(output, 'profile'), { recursive: true });

  console.log('启动 CreaOne：' + executable);
  console.log('隔离数据目录：' + output);
  const child = spawn(executable, ['--user-data-dir=' + join(output, 'profile')], {
    env: {
      ...process.env,
      CREAONE_HOME: join(output, 'home'),
      CREAONE_METRICS_FILE: electronFile,
      VITE_DEV_SERVER_URL: '',
      CREAONE_DEVTOOLS: '',
    },
    stdio: 'ignore',
  });
  let exited = false;
  let exitCode;
  const exitPromise = new Promise(resolveExit => {
    child.once('exit', code => {
      exited = true;
      exitCode = code;
      resolveExit(code);
    });
  });
  const stopSampler = { current: false };
  const processTimer = setInterval(async () => {
    if (stopSampler.current) return;
    const latest = latestElectron(electronFile);
    if (!latest) return;
    try {
      const processes = await listProcesses();
      const electronPids = [...new Set([latest.pid, ...(latest.metrics ?? []).map(metric => metric.pid)])]
        .filter(pid => Number.isInteger(pid));
      appendJsonLine(collectorFile, {
        kind: 'process-snapshot',
        timestamp: Date.now(),
        external: externalDescendants(processes, electronPids),
      });
    } catch {
      // 占用系统进程表的短暂失败不会中断基线。
    }
  }, PROCESS_SAMPLE_MS);

  const mark = (phase, action = 'start') => {
    appendJsonLine(collectorFile, { kind: 'phase', phase, action, timestamp: Date.now() });
  };
  try {
    const startedAt = Date.now();
    while (Date.now() - startedAt < 90_000) {
      const latest = latestElectron(electronFile);
      if (latest?.metrics?.some(metric => metric.type === 'Tab')) break;
      if (exited) throw new Error('应用在窗口就绪前退出，退出码 ' + exitCode);
      await sleep(SAMPLE_MS);
    }
    const latest = latestElectron(electronFile);
    if (!latest?.metrics?.some(metric => metric.type === 'Tab')) {
      throw new Error('90 秒内没有看到工作台渲染进程');
    }
    console.log('\n首次运行请在设置中开启“托盘低内存”并将延迟设为 300 秒，准备好四份大日志或 Diff。');
    console.log(`等待 ${options.settleSeconds} 秒让冷启动稳定…`);
    await sleep(options.settleSeconds * 1000);

    mark('idle');
    console.log(`空闲采样 ${options.idleSeconds} 秒…`);
    await sleep(options.idleSeconds * 1000);
    mark('idle', 'end');

    await prompt('\n请关闭 CreaOne 窗口到托盘，确认窗口已隐藏');
    mark('tray');
    const trayStarted = Date.now();
    let sawRenderer = true;
    let released = false;
    console.log(`托盘观察 ${options.traySeconds} 秒；检测到界面释放后会自动标记…`);
    while (Date.now() - trayStarted < options.traySeconds * 1000) {
      const current = latestElectron(electronFile);
      const hasRenderer = current?.metrics?.some(metric => metric.type === 'Tab');
      if (hasRenderer) sawRenderer = true;
      if (!released && sawRenderer && !hasRenderer) {
        released = true;
        mark('tray', 'end');
        mark('tray-released');
        console.log('已检测到渲染进程释放。');
      }
      if (!current) break;
      await sleep(SAMPLE_MS);
    }
    if (!released) {
      const deadline = Date.now() + options.releaseGraceSeconds * 1000;
      while (Date.now() < deadline) {
        const current = latestElectron(electronFile);
        const hasRenderer = current?.metrics?.some(metric => metric.type === 'Tab');
        if (!hasRenderer) {
          released = true;
          mark('tray', 'end');
          mark('tray-released');
          console.log('已检测到渲染进程释放。');
          break;
        }
        await sleep(SAMPLE_MS);
      }
    }
    if (!released) {
      console.warn('尚未检测到渲染进程释放；请确认已开启托盘低内存、延迟为 300 秒，并等待计时结束。');
      mark('tray', 'end');
    } else {
      await sleep(5_000);
      mark('tray-released', 'end');
    }

    await prompt('\n请从托盘打开工作台，打开四份大日志或 Diff 到可见状态');
    mark('preview');
    console.log(`预览峰值采样 ${options.previewSeconds} 秒…`);
    await sleep(options.previewSeconds * 1000);
    mark('preview', 'end');

    console.log(`\n请现在从托盘选择“退出 CreaOne”。退出后脚本会自动观察 ${options.closedSeconds} 秒。`);
    const beforeExit = Date.now();
    while (!exited && Date.now() - beforeExit < 300_000) await sleep(SAMPLE_MS);
    if (!exited) throw new Error('5 分钟内未检测到应用退出');
    await sleep(1_000);
    mark('closed');
    console.log(`应用已退出，继续观察 ${options.closedSeconds} 秒…`);
    await sleep(options.closedSeconds * 1000);
    mark('closed', 'end');
  } finally {
    stopSampler.current = true;
    clearInterval(processTimer);
    if (!exited) {
      child.kill();
      await Promise.race([exitPromise, sleep(5_000)]);
    }
  }

  const electronRows = parseMetricsText(readFileSync(electronFile, 'utf8'));
  const collectorRows = parseMetricsText(readFileSync(collectorFile, 'utf8'));
  const summary = summarizeDesktopTrace(electronRows, collectorRows);
  writeFileSync(join(output, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
  const markdown = renderDesktopSummary(summary) + '\n';
  writeFileSync(join(output, 'summary.md'), markdown, 'utf8');
  console.log('\n' + markdown);
  console.log('结果已保存到 ' + output);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(helpText());
    return;
  }
  if (!options.app) throw new Error('必须用 --app 指定打包后的 CreaOne 可执行文件或 .app');
  await collect(options);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
