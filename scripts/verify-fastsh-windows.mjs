import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fastshReportedDurationMs, identifyFastshTools } from '../src/tools/fastsh-protocol.ts';
import { FastshRuntime } from '../src/runtime/fastsh.ts';

const execFileAsync = promisify(execFile);
const argumentValue = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : fallback;
};
const fastshPath = argumentValue('--fastsh', process.env.FASTSH_PATH);
const iterations = Number(argumentValue('--iterations', '3'));
const reportPath = argumentValue('--json');
const powershell = join(process.env.SystemRoot ?? String.raw`C:\Windows`,
  'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

if (process.platform !== 'win32') {
  throw new Error('该脚本只能在 Windows 实机运行');
}
if (!fastshPath) throw new Error('请用 --fastsh <fastsh.exe> 或 FASTSH_PATH 指定真实 fastsh 可执行文件');
if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > 20) {
  throw new Error('--iterations 必须是 1 到 20 的整数');
}

function powershellCommand(script) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded];
}

function median(values) {
  const ordered = [...values].sort((left, right) => left - right);
  return ordered[Math.floor(ordered.length / 2)];
}

function text(result) {
  return (result?.content ?? []).filter(item => item.type === 'text').map(item => item.text ?? '').join('\n');
}

async function timeNative(command, cwd) {
  const started = performance.now();
  const { stdout, stderr } = await execFileAsync(powershell, powershellCommand(command), {
    cwd, timeout: 60_000, maxBuffer: 4 * 1024 * 1024,
  });
  return { durationMs: Math.round(performance.now() - started), stdout, stderr };
}

function fixture(root) {
  mkdirSync(join(root, 'src'));
  for (let index = 0; index < 160; index++) {
    const lines = Array.from({ length: 80 }, (_, line) => {
      // 只有每 16 个文件的一行包含 needle-target，便于双方用同一条件核对完整结果集。
      if (index % 16 === 0 && line === 42) return `needle-target file=${index} line=${line}`;
      return line % 17 === 0 ? `needle-token file=${index} line=${line}` : `ordinary content ${index}:${line}`;
    });
    writeFileSync(join(root, 'src', `sample-${String(index).padStart(3, '0')}.txt`), lines.join('\n'));
  }
  const events = Array.from({ length: 4000 }, (_, index) => ({
    id: `event-${index}`,
    level: index % 11 === 0 ? 'error' : 'info',
    message: `payload ${createHash('sha256').update(String(index)).digest('hex').slice(0, 24)}`,
  }));
  writeFileSync(join(root, 'events.json'), JSON.stringify(events));
  writeFileSync(join(root, 'dirty.txt'), 'uncommitted benchmark fixture\n');
}

const expectedFileSearchResults = Array.from({ length: 10 }, (_, nth) => {
  const index = nth * 16;
  return `src/sample-${String(index).padStart(3, '0')}.txt:43:needle-target file=${index} line=42`;
}).sort();
const expectedJsonIds = Array.from({ length: 50 }, (_, nth) => `event-${nth * 11}`);

/** fastsh 会把计时页脚追加在结果末尾；核对命令输出时先去掉它，避免页脚被算作结果行。 */
function stripFastshFooter(output) {
  return output.replace(/(?:\r?\n)?\[\d+(?:\.\d+)?ms\s+·[^\]]*\]\s*$/u, '');
}

/** 按官方 run_batch 回执拆分每个 job，并去掉各自的计时页脚与批次汇总页脚。 */
function parseFastshBatchOutput(output) {
  const jobs = [];
  let batchFooter;
  let current;
  for (const line of output.split(/\r?\n/u)) {
    const summary = /^\[\d+(?:\.\d+)?ms\s+·\s+(\d+)\s+jobs(?:\s+·[^\]]*)?\]$/u.exec(line);
    if (summary) {
      batchFooter = { text: line, jobCount: Number(summary[1]) };
      current = undefined;
      continue;
    }
    const header = /^=== \[(\d+) · ([^\]]+)\] .* ===$/u.exec(line);
    if (header) {
      current = { index: Number(header[1]), id: header[2], lines: [] };
      jobs.push(current);
      continue;
    }
    current?.lines.push(line);
  }
  return {
    jobs: jobs.map(job => {
      const lines = [...job.lines];
      while (lines.at(-1) === '') lines.pop();
      const footer = lines.pop();
      const matched = footer !== undefined && /^\[\d+(?:\.\d+)?ms\s+·[^\]]+\]$/u.test(footer);
      if (!matched) return { index: job.index, id: job.id, footer, output: null };
      while (lines.at(-1) === '') lines.pop();
      return { index: job.index, id: job.id, footer, output: lines.join('\n') };
    }),
    batchFooter,
  };
}

/** 原生输出绝对路径、fastsh 输出相对路径；统一成 `src/...` 并按行排序后比较实际结果。 */
function normalizeSearchResults(output) {
  return output
    .split(/\r?\n/u)
    .map(line => line.trimEnd())
    .filter(Boolean)
    .map(line => {
      const portable = line.replaceAll('\\', '/');
      const index = portable.lastIndexOf('/src/');
      return index >= 0 ? portable.slice(index + 1) : portable;
    })
    .sort();
}

const scenarios = [
  {
    name: 'file-search',
    native: "Get-ChildItem -Recurse -File src | Select-String -SimpleMatch 'needle-target' | "
      + "Select-Object -First 40 | ForEach-Object { \"$($_.Path):$($_.LineNumber):$($_.Line)\" }",
    fastsh: 'rg -n needle-target src | head -n 40',
    validate: output =>
      JSON.stringify(normalizeSearchResults(output)) === JSON.stringify(expectedFileSearchResults),
  },
  {
    name: 'json-analysis',
    // Windows PowerShell 5.1 的 ConvertFrom-Json 不会把数组逐项管道输出，先赋值给变量再过滤。
    native: "$events = Get-Content events.json -Raw | ConvertFrom-Json; "
      + "$events | Where-Object { $_.level -eq 'error' } | Select-Object -First 50 | "
      + "ForEach-Object { $_.id }",
    fastsh: "jq -r '.[] | select(.level == \"error\") | .id' events.json | head -n 50",
    validate: output => {
      const lines = output.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
      return lines.length === expectedJsonIds.length &&
        lines.every((line, index) => line === expectedJsonIds[index]);
    },
  },
  {
    name: 'git-status',
    native: 'git status --short',
    fastsh: 'git status --short',
    validate: output => {
      const lines = output.split(/\r?\n/u).map(line => line.trimEnd()).filter(Boolean);
      return lines.includes(' M dirty.txt') && !lines.includes('?? dirty.txt');
    },
  },
];

const root = mkdtempSync(join(tmpdir(), 'creaone fastsh benchmark-'));
fixture(root);
const outsideRoot = mkdtempSync(join(tmpdir(), 'creaone fastsh outside-'));
const junction = join(root, 'junction-outside');
let junctionEscapeBlocked = false;
try {
  symlinkSync(outsideRoot, junction, 'junction');
  let invoked = false;
  const guard = new FastshRuntime({
    platform: 'win32',
    store: { agentConfig: () => ({ fastshAccelerationEnabled: true }) },
    mcp: {
      fastshProviders: () => [{
        serverId: 'verify-guard', serverName: 'verify-guard', riskLevel: 'L1', root: { kind: 'none' }, tools: [],
      }],
      fastshConnectionErrors: () => [],
      callFastsh: async () => {
        invoked = true;
        return { content: [{ type: 'text', text: 'should not run' }] };
      },
    },
  });
  const escaped = await guard.executeReadOnlyShell('rg needle src', 5000, {
    cwd: junction, workspaceRoot: root, protectedHome: join(outsideRoot, 'protected'),
    sessionId: 'verify-junction', turnId: 'verify-junction',
  }, AbortSignal.timeout(5_000));
  if (invoked || escaped.attempted) throw new Error('fastsh 自动路由未拦截指向工作区外的 junction cwd');
  junctionEscapeBlocked = true;
} finally {
  rmSync(junction, { recursive: true, force: true });
  rmSync(outsideRoot, { recursive: true, force: true });
}
await execFileAsync('git', ['init', '-q'], { cwd: root });
await execFileAsync('git', ['config', 'user.email', 'benchmark@example.invalid'], { cwd: root });
await execFileAsync('git', ['config', 'user.name', 'CreaOne Benchmark'], { cwd: root });
await execFileAsync('git', ['add', '.'], { cwd: root });
await execFileAsync('git', ['commit', '-q', '-m', 'benchmark fixture'], { cwd: root });
writeFileSync(join(root, 'dirty.txt'), 'second uncommitted version\n');

let client;
let sessionId;
const transport = new StdioClientTransport({
  command: resolve(fastshPath),
  args: ['mcp', '--root', root],
  cwd: root,
  env: { ...process.env, FASTSH_NO_METRICS: '1' },
  stderr: 'pipe',
});
const mcpCalls = { count: 0 };
const call = async (name, args) => {
  mcpCalls.count++;
  return client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 });
};

try {
  client = new Client({ name: 'CreaOne-fastsh-verifier', version: '1.0.0' });
  await client.connect(transport);
  const listed = await client.listTools();
  if (!identifyFastshTools(listed.tools.map(tool => ({
    name: tool.name, description: tool.description ?? '', inputSchema: tool.inputSchema,
  })))) throw new Error('真实服务未通过 fastsh v2.0.3 工具定义身份校验');

  const nativeRuns = [];
  for (let iteration = 0; iteration < iterations; iteration++) {
    const samples = [];
    const started = performance.now();
    for (const scenario of scenarios) {
      const result = await timeNative(scenario.native, root);
      if (!scenario.validate(result.stdout)) throw new Error(`原生基线输出不符合预期：${scenario.name}`);
      samples.push({ name: scenario.name, durationMs: result.durationMs });
    }
    nativeRuns.push({
      iteration: iteration + 1, toolCalls: scenarios.length, samples,
      totalMs: Math.round(performance.now() - started),
    });
  }

  const fastshRuns = [];
  for (let iteration = 0; iteration < iterations; iteration++) {
    const samples = [];
    const started = performance.now();
    for (const scenario of scenarios) {
      const result = await call('run', { cmd: scenario.fastsh, cwd: root, timeout_ms: 60_000 });
      const output = stripFastshFooter(text(result));
      if (result.isError || !scenario.validate(output)) throw new Error(`fastsh run 输出不符合预期：${scenario.name}`);
      samples.push({
        name: scenario.name, durationMs: fastshReportedDurationMs(result),
      });
    }
    fastshRuns.push({
      iteration: iteration + 1, toolCalls: scenarios.length, samples,
      totalMs: Math.round(performance.now() - started),
    });
  }

  const batchRuns = [];
  for (let iteration = 0; iteration < iterations; iteration++) {
    const started = performance.now();
    const result = await call('run_batch', {
      cwd: root,
      fail_fast: false,
      jobs: scenarios.map(scenario => ({ id: scenario.name.replaceAll('-', '_'), cmd: scenario.fastsh })),
      timeout_ms: 60_000,
    });
    const output = text(result);
    const parsedBatch = parseFastshBatchOutput(output);
    if (result.isError || parsedBatch.jobs.length !== scenarios.length ||
        parsedBatch.batchFooter?.jobCount !== scenarios.length) {
      throw new Error('fastsh run_batch 未返回完整的逐项回执');
    }
    for (const [index, scenario] of scenarios.entries()) {
      const job = parsedBatch.jobs[index];
      const expectedId = scenario.name.replaceAll('-', '_');
      if (job.index !== index + 1 || job.id !== expectedId || job.output === null ||
          !scenario.validate(job.output)) {
        throw new Error(`fastsh run_batch 的逐项结果不符合预期：${scenario.name}`);
      }
    }
    batchRuns.push({
      iteration: iteration + 1, toolCalls: 1, totalMs: Math.round(performance.now() - started),
      reportedDurationMs: fastshReportedDurationMs(result), output,
    });
  }

  // fastsh --root 会拒绝执行测试根目录之外的绝对路径，使用 PATH 中已安装的 node。
  const sessionCommand = `node -e "console.log('session-ready'); setTimeout(() => {}, 500)"`;
  const sessionStartedAt = performance.now();
  const sessionStart = await call('session', { action: 'start', cmd: sessionCommand, cwd: root });
  if (sessionStart.isError) throw new Error('fastsh session start 返回错误');
  const startText = text(sessionStart);
  sessionId = /^session (s\d+) started \(pid \d+\)/iu.exec(startText)?.[1];
  if (!sessionId) throw new Error('fastsh session start 未返回会话 ID');
  const sessionRead = await call('session', {
    action: 'read', id: sessionId, wait_for: '@exit', timeout_ms: 10_000,
  });
  if (sessionRead.isError) throw new Error('fastsh session read 返回错误');
  // 初始输出可能已随 start 回执返回，合并 start/read 两份输出再验收。
  const sessionOutput = `${startText}\n${text(sessionRead)}`;
  if (!sessionOutput.includes('session-ready')) throw new Error('fastsh session 未返回预期输出');
  const sessionDurationMs = Math.round(performance.now() - sessionStartedAt);

  const summary = {
    protocol: {
      verifiedTools: ['run', 'run_batch', 'session'],
      schemaRevision: '1.5-2.x (source-verified against fastsh v2.0.3)',
    },
    environment: {
      windows: process.env.OS ?? 'Windows', node: process.version, fastsh: resolve(fastshPath),
      iterations, fixtureRoot: root,
    },
    security: { junctionEscapeBlocked },
    scenarios,
    native: {
      toolCallsPerIteration: scenarios.length,
      medianTotalMs: median(nativeRuns.map(run => run.totalMs)),
      medianByScenarioMs: Object.fromEntries(scenarios.map(scenario => [
        scenario.name, median(nativeRuns.map(run => run.samples.find(sample => sample.name === scenario.name).durationMs)),
      ])),
      runs: nativeRuns,
    },
    fastshRun: {
      toolCallsPerIteration: scenarios.length,
      medianTotalMs: median(fastshRuns.map(run => run.totalMs)),
      medianByScenarioMs: Object.fromEntries(scenarios.map(scenario => [
        scenario.name, median(fastshRuns.map(run => run.samples.find(sample => sample.name === scenario.name).durationMs)),
      ])),
      runs: fastshRuns,
    },
    fastshBatch: {
      toolCallsPerIteration: 1,
      medianTotalMs: median(batchRuns.map(run => run.totalMs)),
      medianReportedDurationMs: median(batchRuns.map(run => run.reportedDurationMs)),
      runs: batchRuns,
    },
    session: {
      startAndReadMs: sessionDurationMs, id: sessionId, output: sessionOutput,
      mcpCalls: 2,
    },
    mcpCallsTotal: mcpCalls.count,
    note: '耗时来自本次 Windows 实机；不据此宣称固定加速倍数。批量调用数以一次 MCP 请求计。',
  };
  if (reportPath) writeFileSync(resolve(reportPath), JSON.stringify(summary, null, 2) + '\n');
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
} finally {
  if (client && sessionId) {
    await client.callTool({ name: 'session', arguments: { action: 'kill', id: sessionId } },
      undefined, { timeout: 10_000 }).catch(() => {});
  }
  await client?.close().catch(() => {});
  rmSync(root, { recursive: true, force: true });
}
