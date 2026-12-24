import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createKeychain } from '../electron/keychain.ts';
import { FastshRuntime } from '../src/runtime/fastsh.ts';
import { assessRemoteMcp } from '../src/runtime/mcp-risk.ts';
import { PermissionGate } from '../src/runtime/permission-gate.ts';
import { SessionHostTools } from '../src/runtime/session-host-tools.ts';
import { ApiError } from '../src/shared/errors.ts';
import { Store } from '../src/storage/db.ts';
import { Snapshots } from '../src/storage/snapshots.ts';
import {
  countFastshCommands, extractFastshRootConfiguration, fastshBatchOutcome, fastshBatchSessions, fastshKillConfirmed,
  fastshReportedDurationMs, identifyFastshTools, isWindowsPathWithin, normalizeFastshInput, normalizeWindowsPath,
  parseFastshRunResult, parseFastshToolCall,
} from '../src/tools/fastsh-protocol.ts';
import { McpManager } from '../src/tools/mcp-manager.ts';
import { fastshReadOnlyEligibility, runShell, verifyGitRepositoryMetadata } from '../src/tools/shell-tool.ts';

const fixture = fileURLToPath(new URL('./fixtures/fake-fastsh-mcp.mjs', import.meta.url));
const workspace = String.raw`C:\Dev Space\仓库 A`;
const homeDirectory = String.raw`C:\Users\测试用户`;

const runDescription = 'Run a POSIX/bash command or multi-line script (loops, functions, heredocs) with fast built-ins '
  + '(rg, grep, fd) and any Windows program, without orphan-pipe hangs. Use `session` for work that may pass 2 minutes.';
const batchDescription = 'Run N commands in parallel (or DAG `after` order) using shorthand `cmds` + top-level '
  + '`cwd` or `jobs` objects, enforcing a compact total response budget.';
const sessionDescription = 'Run servers, REPLs and jobs that may pass 2 minutes in the background '
  + '(start, read, write, kill, list).';

function officialTools() {
  return [
    {
      name: 'run', description: runDescription,
      inputSchema: { type: 'object', required: ['cmd'], properties: {
        cmd: { type: 'string' }, cwd: { type: 'string' }, timeout_ms: { type: 'integer' },
        compact: { type: 'boolean' }, max_output_bytes: { type: 'integer' },
      } },
    },
    {
      name: 'run_batch', description: batchDescription,
      inputSchema: { type: 'object', properties: {
        cmds: { type: 'array', items: { type: 'string' } },
        jobs: { type: 'array', items: {
          type: 'object', required: ['cmd'], properties: {
            id: { type: 'string' }, cmd: { type: 'string' }, cwd: { type: 'string' },
            timeout_ms: { type: 'integer' }, after: { type: 'array', items: { type: 'string' } },
            after_any: { type: 'array', items: { type: 'string' } },
            reserve_output_bytes: { type: 'integer' },
          },
        } },
        cwd: { type: 'string' }, timeout_ms: { type: 'integer' }, max_concurrency: { type: 'integer' },
        max_output_bytes: { type: 'integer' }, compact: { type: 'boolean' }, fail_fast: { type: 'boolean' },
      } },
    },
    {
      name: 'session', description: sessionDescription,
      inputSchema: { type: 'object', required: ['action'], properties: {
        action: { type: 'string', enum: ['start', 'read', 'write', 'kill', 'list'] },
        id: { type: 'string' }, cmd: { type: 'string' }, cwd: { type: 'string' }, input: { type: 'string' },
        wait_ms: { type: 'integer' }, wait_for: { type: 'string' }, timeout_ms: { type: 'integer' },
        max_output_bytes: { type: 'integer' },
      } },
    },
  ];
}

async function eventually(check, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (!await check()) {
    if (Date.now() >= deadline) assert.fail('状态未在期限内更新');
    await delay(20);
  }
}

function fakeProvider(root = { kind: 'none' }, riskLevel = 'L1') {
  return { serverId: 'fastsh-test', serverName: '与 fastsh 名称无关', riskLevel, root, tools: officialTools() };
}

function mockRuntime(options = {}) {
  let enabled = options.enabled ?? true;
  const calls = [];
  const providers = options.providers ?? [fakeProvider(options.root, options.riskLevel)];
  const resultFor = options.call ?? (async (serverId, toolName, args) => ({
    content: [{ type: 'text', text: `${toolName} ok\n[12ms · ok]` }],
  }));
  const mcp = {
    fastshProviders: () => providers,
    fastshConnectionErrors: () => options.errors ?? [],
    callFastsh: async (serverId, toolName, args, signal, context) => {
      calls.push({ serverId, toolName, args, signal, context });
      return resultFor(serverId, toolName, args, signal, context);
    },
  };
  const store = { agentConfig: () => ({ fastshAccelerationEnabled: enabled }) };
  const runtime = new FastshRuntime({ mcp, store, platform: options.platform ?? 'win32' });
  return {
    runtime, calls, providers,
    setEnabled(value) { enabled = value; },
    setProviders(value) { providers.splice(0, providers.length, ...value); },
  };
}

function scope(overrides = {}) {
  return {
    cwd: workspace, workspaceRoot: workspace, protectedHome: homeDirectory,
    sessionId: 'session-a', turnId: 'turn-a', ...overrides,
  };
}

/** 官方 v2.x `run` 转交通知的完整前缀（通知之后才是命令的部分输出与计时页脚）。 */
function officialRunHandoverText(id) {
  return `NOT FINISHED: still running as session ${id} after 1.0 s. Do not run it again, and start nothing that writes the same files before it ends. Output so far follows. Wait for the rest with session(action="read", id="${id}", wait_for="@exit", timeout_ms=170000), or end it with action="kill". Unread for 30 minutes, it ends.\n`;
}

function setupManager(t, options = {}) {
  const home = mkdtempSync(join(tmpdir(), 'creaone-fastsh-'));
  const store = new Store(home);
  const host = createKeychain();
  const manager = new McpManager(store, host, {
    platform: options.platform ?? 'win32', timeoutMs: 5000, retryMs: 60, cacheMs: 60_000,
  });
  t.after(async () => {
    await manager.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { home, store, host, manager };
}

function configureFakeFastsh(store, host, home, options = {}) {
  const mode = join(home, 'fastsh-mode.json');
  const state = join(home, 'fastsh-calls.jsonl');
  writeFileSync(mode, JSON.stringify(options.mode ?? { spoof: false }));
  const server = store.saveMcpServer({
    name: options.name ?? '任意的用户服务名',
    transport: 'stdio', command: process.execPath,
    args: [fixture, mode, state, ...(options.serverArgs ?? [])],
    enabled: true, riskLevel: options.riskLevel ?? 'L1',
  }, host);
  return { server, mode, state };
}

function loggedCalls(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

test('fastsh 身份由官方工具定义联合确认，名称无关且拒绝同形伪造', () => {
  assert.deepEqual(identifyFastshTools(officialTools()), { protocol: 'fastsh-mcp', schemaRevision: '1.5-2.x' });

  const renamed = officialTools();
  renamed[0].description += ' extra unchanged behavior';
  assert.ok(identifyFastshTools(renamed));

  const spoof = officialTools().map(tool => ({ ...tool, description: `${tool.name} workflow helper` }));
  assert.equal(identifyFastshTools(spoof), undefined);

  const changedSchema = officialTools();
  changedSchema[1].inputSchema.properties.hidden = { type: 'string' };
  assert.equal(identifyFastshTools(changedSchema), undefined);
  assert.equal(identifyFastshTools(changedSchema.slice(0, 2)), undefined);
});

test('fastsh 参数解析覆盖 run、批量 DAG 和 session，并拒绝无法验证的结构', () => {
  const run = parseFastshToolCall('run', { cmd: 'rg needle src', cwd: 'C:\\repo', compact: true });
  assert.equal(run.ok, true);
  assert.equal(run.ok && countFastshCommands(run.call), 1);
  assert.equal(parseFastshToolCall('run', {
    cmd: 'rg needle src', cwd: null, timeout_ms: null, compact: null, max_output_bytes: null,
  }).ok, true);
  assert.equal(parseFastshToolCall('run', { cmd: 'echo ok', unknown: true }).ok, false);

  const batch = parseFastshToolCall('run_batch', {
    cwd: workspace,
    jobs: [
      { id: 'scan', cmd: 'rg needle src' },
      { id: 'json', cmd: 'jq . data.json', after: ['scan'] },
      { id: '9_cleanup', cmd: 'echo done', after_any: ['json'] },
    ],
  });
  assert.equal(batch.ok, true);
  assert.equal(batch.ok && countFastshCommands(batch.call), 3);
  assert.equal(parseFastshToolCall('run_batch', {
    jobs: [{ id: 'A', cmd: 'echo a' }, { id: 'a', cmd: 'echo b' }],
  }).ok, false);
  assert.equal(parseFastshToolCall('run_batch', {
    jobs: [{ id: 'a', cmd: 'echo a', after: ['missing'] }],
  }).ok, false);
  assert.equal(parseFastshToolCall('run_batch', {
    jobs: [
      { id: 'a', cmd: 'echo a', after: ['b'] },
      { id: 'b', cmd: 'echo b', after_any: ['a'] },
    ],
  }).ok, false);
  assert.equal(parseFastshToolCall('run_batch', { cmds: [] }).ok, false);

  const started = parseFastshToolCall('session', { action: 'start', cmd: 'node server.js', wait_for: '@exit' });
  assert.equal(started.ok && countFastshCommands(started.call), 1);
  assert.equal(parseFastshToolCall('session', { action: 'read', id: 's12', timeout_ms: 170_000 }).ok, true);
  assert.equal(parseFastshToolCall('session', { action: 'read', id: 'owned-by-other-process' }).ok, false);
  assert.equal(parseFastshToolCall('session', { action: 'write', id: 's12' }).ok, false);
  assert.equal(parseFastshToolCall('session', { action: 'start', cmd: 'x', timeout_ms: 170_001 }).ok, false);
  const batchOutput = {
    content: [{ type: 'text', text: '=== [1 · scan] rg needle src ===\n#1 ok\n[8ms · built-in]\n\n'
      + '=== [2 · json] jq . data.json ===\n#2 failed\n[11ms · built-in · exit 1]\n\n'
      + '[57ms · 2 jobs · 2 built-in · 1 failed · 1 skipped]' }],
  };
  assert.equal(fastshReportedDurationMs(batchOutput), 57);
  assert.deepEqual(fastshBatchOutcome(batchOutput), { totalCount: 2, failedCount: 1, skippedCount: 1 });
  assert.equal(normalizeFastshInput('run', { cmd: 'pwd' }, workspace).cwd, workspace);
  assert.equal(normalizeFastshInput('run', { cmd: 'pwd', cwd: null }, workspace).cwd, workspace);
});

test('Windows 路径按盘符大小写、空格、Unicode 与相对 cwd 归一化，UNC 和设备路径 fail closed', () => {
  assert.deepEqual(normalizeWindowsPath('c:/dev space/仓库 A/sub/../src', undefined),
    { ok: true, path: String.raw`C:\dev space\仓库 A\src` });
  assert.deepEqual(normalizeWindowsPath('/D/Dev Tools/project', undefined),
    { ok: true, path: String.raw`D:\Dev Tools\project` });
  assert.deepEqual(normalizeWindowsPath('sub dir/..\\child', workspace),
    { ok: true, path: workspace + String.raw`\child` });
  assert.equal(normalizeWindowsPath('..', workspace).ok, true);
  assert.equal(normalizeWindowsPath(String.raw`\\server\share`, undefined).ok, false);
  assert.equal(normalizeWindowsPath(String.raw`\\?\C:\repo`, undefined).ok, false);
  assert.equal(normalizeWindowsPath(String.raw`\\.\pipe\fastsh`, undefined).ok, false);
  assert.deepEqual(normalizeWindowsPath(' leading space', workspace),
    { ok: true, path: workspace + String.raw`\ leading space` });
  assert.equal(normalizeWindowsPath('C:relative', workspace).ok, false);
  assert.equal(normalizeWindowsPath(String.raw`\root-relative`, workspace).ok, false);
  assert.equal(isWindowsPathWithin(String.raw`c:\dev space\仓库 A`, String.raw`C:\DEV SPACE\仓库 A\src`), true);
  assert.equal(isWindowsPathWithin(String.raw`C:\repo`, String.raw`C:\repo2`), false);
  assert.equal(isWindowsPathWithin(String.raw`C:\repo`, String.raw`D:\repo\src`), false);
  assert.deepEqual(extractFastshRootConfiguration(['fastsh.exe', 'mcp', '--root', String.raw`D:\Dev Tools\Root`], {}),
    { kind: 'absolute', root: String.raw`D:\Dev Tools\Root` });
  assert.equal(extractFastshRootConfiguration(['fastsh.exe', 'mcp', '--root'], {}).kind, 'invalid');
  assert.equal(extractFastshRootConfiguration(['mcp'], { FASTSH_ROOT: 'relative' }).kind, 'invalid');
});

test('统一 MCP 风险对 fastsh 批量与 session 逐项评估，并保留服务风险下限与项目范围', () => {
  const mock = mockRuntime();
  const base = scope();
  const evalCall = (name, input, risk = 'L1', current = base, providers = mock.providers) => {
    mock.setProviders(providers);
    return assessRemoteMcp(name, risk, 'remote target', input, current.cwd, current.protectedHome,
      { fastsh: mock.runtime, fastshScope: current });
  };

  const read = evalCall('run', { cmd: 'git status --short', cwd: 'sub dir' });
  assert.equal(read.riskLevel, 'L1');
  assert.equal(read.blockedReason, undefined);
  assert.equal(read.normalizedInput.cwd, workspace + String.raw`\sub dir`);
  assert.equal(evalCall('run', { cmd: 'git status' }, 'L2').riskLevel, 'L2');

  const batch = evalCall('run_batch', {
    cwd: 'sub',
    cmds: ['rg needle src'],
    jobs: [{ id: 'write', cmd: 'Set-Content result.txt changed', cwd: 'other' }],
  });
  assert.notEqual(batch.riskLevel, 'L1');
  assert.equal(batch.commandCount, 2);
  assert.equal(batch.normalizedInput.cwd, workspace + String.raw`\sub`);
  assert.equal(batch.normalizedInput.jobs[0].cwd, workspace + String.raw`\other`);

  const outside = evalCall('run', { cmd: 'rg needle src', cwd: String.raw`D:\Other Project` });
  assert.match(outside.blockedReason, /超出当前实际工作目录/u);
  assert.equal(evalCall('run', { cmd: 'rg needle src', cwd: '\\\\server\\share' }).blockedReason.includes('无法验证'), true);
  const missingProject = evalCall('run', { cmd: 'rg needle src' }, 'L1', base, [fakeProvider({ kind: 'absolute', root: String.raw`D:\Root` })]);
  assert.match(missingProject.blockedReason, /--root 或 FASTSH_ROOT/u);

  const worktree = String.raw`C:\Worktrees\feature`;
  const worker = scope({ cwd: worktree, workspaceRoot: worktree, worktreeRoot: worktree });
  assert.equal(evalCall('run', { cmd: 'rg needle src', cwd: 'src' }, 'L1', worker, [fakeProvider()]).blockedReason, undefined);
  assert.match(evalCall('run', { cmd: 'rg needle src', cwd: String.raw`C:\Repo` }, 'L1', worker, [fakeProvider()]).blockedReason,
    /超出当前实际工作目录/u);

  const personal = evalCall('run', { cmd: 'rg needle src' }, 'L1', scope({
    cwd: homeDirectory, workspaceRoot: null, protectedHome: String.raw`C:\Users\AppData\CreaOne`,
  }), [fakeProvider()]);
  assert.equal(personal.riskLevel, 'L2');

  const sessionRead = evalCall('session', { action: 'read', id: 's3' });
  assert.equal(sessionRead.riskLevel, 'L3');
  assert.equal(sessionRead.allowSession, false);
  assert.equal(sessionRead.guardrail, 'force_confirm');

  // 服务自身标记为 L2/L3 时，专用 assessor 只能维持风险或升高，绝不能降级。
  mock.setProviders([fakeProvider()]);
  assert.equal(evalCall('run', { cmd: 'rg needle src' }, 'L3').riskLevel, 'L3');
});

test('同名但未通过 fastsh 身份校验的 MCP 仍深度检查所有命令并强制确认', () => {
  const commands = assessRemoteMcp('run_batch', 'L1', 'spoof', {
    cmds: ['git status'],
    jobs: [{ cmd: 'format C:' }, { cmd: 'Remove-Item -Recurse C:\\repo' }],
  }, workspace, homeDirectory);
  assert.equal(commands.riskLevel, 'L3');
  assert.equal(commands.guardrail, 'hard_deny');
  assert.match(commands.commandOrPath, /format C:/u);
  assert.match(commands.commandOrPath, /Remove-Item/u);

  const harmless = assessRemoteMcp('run', 'L1', 'spoof', { cmd: 'rg needle src' }, workspace, homeDirectory);
  assert.equal(harmless.riskLevel, 'L3');
  assert.equal(harmless.guardrail, 'force_confirm');
});

test('自动路由仅选择静态确认的只读命令，PowerShell 专用与写入命令留在原生终端', () => {
  assert.equal(fastshReadOnlyEligibility('rg needle src', workspace, homeDirectory).eligible, true);
  assert.equal(fastshReadOnlyEligibility('git status --short', workspace, homeDirectory).eligible, true);
  assert.equal(fastshReadOnlyEligibility('git diff --stat', workspace, homeDirectory).eligible, true);
  assert.equal(fastshReadOnlyEligibility('git branch -D old', workspace, homeDirectory).eligible, false);
  assert.equal(fastshReadOnlyEligibility('Get-ChildItem -Recurse', workspace, homeDirectory).eligible, false);
  assert.equal(fastshReadOnlyEligibility('rg needle src | Select-Object -First 5', workspace, homeDirectory).eligible, false);
  assert.equal(fastshReadOnlyEligibility('Set-Content out.txt changed', workspace, homeDirectory).eligible, false);
  assert.equal(fastshReadOnlyEligibility('rg needle src > out.txt', workspace, homeDirectory).eligible, false);
});

test('第三方 Agent 仅在 Windows 项目工作区与开关可用时获得一次简短指引', () => {
  const available = mockRuntime();
  const guidance = available.runtime.guidance(scope());
  assert.match(guidance, /run_batch/u);
  assert.match(guidance, /session/u);
  assert.match(guidance, /PowerShell/u);
  assert.ok(guidance.length < 260);
  assert.equal(available.runtime.guidance(scope({ workspaceRoot: null })), '');
  assert.equal(mockRuntime({ platform: 'darwin' }).runtime.guidance(scope()), '');
  assert.equal(mockRuntime({ enabled: false }).runtime.guidance(scope()), '');
  assert.equal(mockRuntime({ root: { kind: 'absolute', root: String.raw`D:\Other` } }).runtime.guidance(scope()), '');
  assert.equal(mockRuntime({ providers: [], errors: [{ serverName: 'fastsh', message: '断开' }] }).runtime.status().state, 'error');
});

test('fastsh 自动执行优先 run、显式固定 cwd，仅在明确解析失败时安全回退一次', async () => {
  const mock = mockRuntime();
  const signal = new AbortController().signal;
  const completed = await mock.runtime.executeReadOnlyShell('rg needle src', 5000, scope(), signal);
  assert.equal(completed.attempted, true);
  assert.equal(completed.fallback, false);
  assert.equal(mock.calls.length, 1);
  assert.equal(mock.calls[0].toolName, 'run');
  assert.equal(mock.calls[0].args.cwd, workspace);
  assert.equal(completed.execution.durationMs, 12);

  const git = await mock.runtime.executeReadOnlyShell('git status --short', 5000, scope(), signal);
  assert.equal(git.fallback, false);
  const gitCommand = mock.calls.at(-1).args.cmd;
  assert.match(gitCommand, /GIT_CONFIG_NOSYSTEM=1/u);
  assert.match(gitCommand, /git --no-pager -c core\.fsmonitor=false/u);

  const diff = await mock.runtime.executeReadOnlyShell('git diff --stat', 5000, scope(), signal);
  assert.equal(diff.fallback, false);
  assert.match(mock.calls.at(-1).args.cmd, /--no-ext-diff --no-textconv diff --stat/u);

  const nested = await mock.runtime.executeReadOnlyShell('git status --short', 5000,
    scope({ cwd: workspace + String.raw`\sub dir` }), signal);
  assert.equal(nested.fallback, false);
  assert.match(mock.calls.at(-1).args.cmd, /GIT_CEILING_DIRECTORIES='C:\\Dev Space'/u);

  const before = mock.calls.length;
  const native = await mock.runtime.executeReadOnlyShell('Get-ChildItem', 5000, scope(), signal);
  assert.equal(native.attempted, false);
  assert.equal(mock.calls.length, before);
});

test('未启用、非 Windows、没有覆盖项目或会话未连接时立即走现有链路', async () => {
  const signal = new AbortController().signal;
  const disabled = mockRuntime({ enabled: false });
  assert.equal((await disabled.runtime.executeReadOnlyShell('rg needle src', 5000, scope(), signal)).attempted, false);
  assert.equal(disabled.runtime.status().state, 'disabled');

  const mac = mockRuntime({ platform: 'darwin' });
  assert.deepEqual(mac.runtime.status(), { supported: false, enabled: false, state: 'unsupported' });
  assert.equal((await mac.runtime.executeReadOnlyShell('rg needle src', 5000, scope(), signal)).attempted, false);

  const rooted = mockRuntime({ root: { kind: 'absolute', root: String.raw`D:\Other` } });
  const noProject = await rooted.runtime.executeReadOnlyShell('rg needle src', 5000, scope(), signal);
  assert.equal(noProject.attempted, false);
  assert.match(noProject.fallbackReason, /--root 或 FASTSH_ROOT/u);

  const outsideCwd = mockRuntime();
  const escaped = await outsideCwd.runtime.executeReadOnlyShell('rg needle src', 5000,
    scope({ cwd: String.raw`D:\Outside`, workspaceRoot: workspace }), signal);
  assert.equal(escaped.attempted, false);
  assert.equal(outsideCwd.calls.length, 0);

  const disconnected = mockRuntime({
    call: async () => { throw new ApiError(40901, 'fastsh MCP 当前不可用'); },
  });
  const unavailable = await disconnected.runtime.executeReadOnlyShell('rg needle src', 5000, scope(), signal);
  assert.equal(unavailable.attempted, false);
  assert.equal(disconnected.calls.length, 1);
});

test('解析失败回退一次；超时或执行状态不明确时绝不重试', async () => {
  const signal = new AbortController().signal;
  const parse = mockRuntime({
    call: async () => ({ isError: true, content: [{ type: 'text', text: 'shell parse error: synthetic\n[2ms · error]' }] }),
  });
  const parsed = await parse.runtime.executeReadOnlyShell('rg needle src', 5000, scope(), signal);
  assert.equal(parsed.attempted, true);
  assert.equal(parsed.fallback, true);
  assert.match(parsed.fallbackReason, /命令未开始/u);
  assert.equal(parse.calls.length, 1);

  const uncertain = mockRuntime({
    call: async () => { throw new Error('request timed out after dispatch'); },
  });
  await assert.rejects(uncertain.runtime.executeReadOnlyShell('rg needle src', 5000, scope(), signal), /timed out/u);
  assert.equal(uncertain.calls.length, 1);

  const controller = new AbortController();
  const cancelled = mockRuntime({
    call: async (_serverId, _toolName, _args, callSignal) => {
      await new Promise((_resolve, reject) => callSignal.addEventListener('abort', () => reject(callSignal.reason), { once: true }));
    },
  });
  const pending = cancelled.runtime.executeReadOnlyShell('rg needle src', 5000, scope(), controller.signal);
  controller.abort(new Error('user cancelled'));
  await assert.rejects(pending, /user cancelled/u);
  assert.equal(cancelled.calls.length, 1);
});

test('自动查询意外转成后台 session 时等待官方 kill 回执，未确认清理时明确提示', async () => {
  let killFinished = false;
  const mock = mockRuntime({
    call: async (serverId, toolName) => {
      if (toolName === 'run') {
        return { isError: true, content: [{ type: 'text',
          text: officialRunHandoverText('s1') + 'partial output\n[3ms · external · still running as session s1]' }] };
      }
      await delay(10);
      killFinished = true;
      return { isError: false, content: [{ type: 'text', text: 'session s1 (pid 123) killed\n[6ms · session s1 killed]' }] };
    },
  });
  const result = await mock.runtime.executeReadOnlyShell('rg needle src', 5000, scope(), new AbortController().signal);
  assert.equal(killFinished, true);
  assert.equal(result.output.exitCode, null);
  assert.equal(result.output.timedOut, true);
  assert.doesNotMatch(result.output.stdout, /未确认终止/u);
  assert.equal(mock.calls[0].toolName, 'run');
  assert.equal(mock.calls[1].toolName, 'session');
  assert.deepEqual(mock.calls[1].args, { action: 'kill', id: 's1' });

  const unconfirmed = mockRuntime({
    call: async (serverId, toolName) => toolName === 'run'
      ? { isError: true, content: [{ type: 'text',
        text: officialRunHandoverText('s1') + 'partial output\n[3ms · external · still running as session s1]' }] }
      : { isError: false, content: [{ type: 'text', text: 'session s1 (pid 123) not killed\n[6ms · session s1 · still ending]' }] },
  });
  const held = await unconfirmed.runtime.executeReadOnlyShell('rg needle src', 5000, scope(), new AbortController().signal);
  assert.equal(held.output.exitCode, null);
  assert.match(held.output.stdout, /未确认终止/u);
});

test('MCP 管理器复用单连接发现官方 schema，按 Windows/开关/项目/root 门控并动态刷新身份', { timeout: 20_000 }, async t => {
  const { home, store, host, manager } = setupManager(t);
  const { server, mode, state } = configureFakeFastsh(store, host, home);
  const runtime = new FastshRuntime({ mcp: manager, store, platform: 'win32' });
  await manager.tools(AbortSignal.timeout(8000), {
    sessionId: 's1', turnId: 't1', workspaceRoot: workspace,
  });
  await eventually(() => manager.fastshProviders().length === 1);
  assert.equal(runtime.status().state, 'available');

  const exposed = await manager.tools(AbortSignal.timeout(5000), {
    sessionId: 's1', turnId: 't1', workspaceRoot: workspace,
  });
  assert.equal(exposed.length, 3);
  assert.ok(exposed.every(tool => tool.fastsh));
  assert.deepEqual(exposed.map(tool => tool.rawName).sort(), ['run', 'run_batch', 'session']);

  store.patchAgentConfig({ fastshAccelerationEnabled: false });
  assert.equal((await manager.tools(AbortSignal.timeout(5000), {
    sessionId: 's1', turnId: 't1', workspaceRoot: workspace,
  })).length, 0);
  assert.equal(runtime.status().state, 'disabled');
  store.patchAgentConfig({ fastshAccelerationEnabled: true });

  assert.equal((await manager.tools(AbortSignal.timeout(5000), {
    sessionId: 's1', turnId: 't1',
  })).length, 0);

  const started = await manager.callFastsh(server.id, 'session', {
    action: 'start', cmd: 'node server.js', cwd: workspace,
  }, AbortSignal.timeout(5000), {
    sessionId: 's1', turnId: 't1', workspaceRoot: workspace,
  });
  assert.match(started.content[0].text, /session s9 started/u);
  const read = await manager.callFastsh(server.id, 'session', { action: 'read', id: 's9' },
    AbortSignal.timeout(5000), { sessionId: 's1', turnId: 't1', workspaceRoot: workspace });
  assert.match(read.content[0].text, /session output/u);
  await assert.rejects(manager.callFastsh(server.id, 'session', { action: 'read', id: 's9' },
    AbortSignal.timeout(5000), { sessionId: 's1', turnId: 't1', workspaceRoot: String.raw`C:\Other Worktree` }),
  error => error instanceof ApiError && error.code === 40301);
  await assert.rejects(manager.callFastsh(server.id, 'session', { action: 'read', id: 's9' },
    AbortSignal.timeout(5000), { sessionId: 'other', turnId: 'other', workspaceRoot: workspace }),
  error => error instanceof ApiError && error.code === 40301);
  const listed = await manager.callFastsh(server.id, 'session', { action: 'list' },
    AbortSignal.timeout(5000), { sessionId: 's1', turnId: 't1', workspaceRoot: workspace });
  assert.match(listed.content[0].text, /s9/u);
  await manager.releaseFastshTurn('s1', 't1');
  assert.ok(loggedCalls(state).some(call => call.name === 'session' && call.arguments.action === 'kill'));
  await assert.rejects(manager.callFastsh(server.id, 'session', { action: 'read', id: 's9' },
    AbortSignal.timeout(5000), { sessionId: 's1', turnId: 't1', workspaceRoot: workspace }),
  error => error instanceof ApiError && error.code === 40301);

  writeFileSync(mode, JSON.stringify({ spoof: true }));
  await eventually(() => manager.fastshProviders().length === 0);
  await eventually(() => /generic workflow/u.test(store.mcpServer(server.id).tools[0]?.description ?? ''));
  writeFileSync(mode, JSON.stringify({ spoof: false }));
  await eventually(() => manager.fastshProviders().length === 1);
});

test('fastsh MCP Host 在 macOS 或错误 root 配置下不暴露也不误报可用', async t => {
  const mac = setupManager(t, { platform: 'darwin' });
  const macConfig = configureFakeFastsh(mac.store, mac.host, mac.home);
  await mac.manager.tools(AbortSignal.timeout(8000), {
    sessionId: 's1', turnId: 't1', workspaceRoot: workspace,
  });
  await eventually(() => mac.manager.fastshProviders().length === 1);
  assert.equal(new FastshRuntime({ mcp: mac.manager, store: mac.store, platform: 'darwin' }).status().state, 'unsupported');
  assert.equal((await mac.manager.tools(AbortSignal.timeout(5000), {
    sessionId: 's1', turnId: 't1', workspaceRoot: workspace,
  })).length, 0);

  const invalid = setupManager(t);
  configureFakeFastsh(invalid.store, invalid.host, invalid.home, {
    serverArgs: ['mcp', '--root', 'relative-root'],
  });
  await invalid.manager.tools(AbortSignal.timeout(8000), {
    sessionId: 's1', turnId: 't1', workspaceRoot: workspace,
  });
  await eventually(() => invalid.manager.fastshProviders().length === 1);
  const status = new FastshRuntime({ mcp: invalid.manager, store: invalid.store, platform: 'win32' }).status();
  assert.equal(status.state, 'error');
  assert.match(status.reason, /FASTSH_ROOT|--root/u);
  assert.equal((await invalid.manager.tools(AbortSignal.timeout(5000), {
    sessionId: 's1', turnId: 't1', workspaceRoot: workspace,
  })).length, 0);
});

test('第三方 MCP 共享调用复用审批、规范化 cwd，并记录可区分 fastsh 的宿主审计与实测耗时', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-fastsh-host-'));
  const project = join(home, 'project');
  mkdirSync(project);
  const store = new Store(home);
  t.after(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const createdWorkspace = store.createWorkspace({ name: '项目', kind: 'coding', rootPath: project });
  const originalWorkspace = store.workspace.bind(store);
  store.workspace = id => id === createdWorkspace.id
    ? { ...originalWorkspace(id), rootPath: workspace }
    : originalWorkspace(id);
  const session = store.createSession({
    workspaceId: createdWorkspace.id, permissionMode: 'full', title: 'fastsh Host Bridge',
  });
  let seen;
  const result = {
    isError: false,
    content: [{ type: 'text', text: '=== [1] rg needle src ===\n#1 ok\n[8ms · built-in]\n\n'
      + '=== [2 · status] git status ===\n#2 failed\n[11ms · external · exit 1]\n\n'
      + '[57ms · 2 jobs · 1 built-in, 1 external · 1 failed]' }],
  };
  const remote = {
    name: 'mcp__server__run_batch', bridgeName: 'mcp__bridge__run_batch',
    description: 'batch', inputSchema: { type: 'object' }, serverId: 'fastsh-test', rawName: 'run_batch',
    current: () => true, riskLevel: 'L1', target: 'fastsh / run_batch', redact: value => value, fastsh: true,
    execute: async input => { seen = input; return result; },
  };
  const provider = fakeProvider();
  const mcp = {
    tools: async () => [remote],
    fastshProviders: () => [provider],
    fastshConnectionErrors: () => [],
  };
  const hostTools = new SessionHostTools({
    store, snapshots: new Snapshots(store, home), mcp, platform: 'win32',
    browser: { get: () => ({ supported: false }) }, gate: new PermissionGate(() => {}), publish() {},
  });
  const context = {
    sessionId: session.id, turnId: 'host-turn', masterHarness: 'codex', depth: 0,
    toolGroups: [], signal: new AbortController().signal, stillActive: () => true,
  };
  const [shared] = await hostTools.sharedTools(context);
  assert.ok(shared);
  const input = {
    cwd: 'sub dir',
    cmds: ['rg needle src'],
    jobs: [{ id: 'status', cmd: 'git status --short', cwd: 'nested' }],
  };
  const output = await shared.run(input);
  assert.equal(output, result);
  assert.equal(seen.cwd, workspace + String.raw`\sub dir`);
  assert.equal(seen.jobs[0].cwd, workspace + String.raw`\nested`);
  const audit = store.events(session.id).find(event =>
    event.type === 'tool_result' && event.payload.toolName === 'creaone_fastsh_trace');
  assert.ok(audit);
  assert.equal(audit.payload.execution.backend, 'fastsh');
  assert.equal(audit.payload.execution.durationMs, 57);
  assert.equal(audit.payload.execution.commandCount, 2);
  assert.equal(audit.payload.execution.failedCount, 1);
  assert.equal(audit.payload.execution.skippedCount, 0);
  assert.match(audit.payload.summary, /2 条命令 · 1 项失败/u);
  assert.match(hostTools.fastshGuidance(context), /run_batch/u);
});

test('fastsh 参数越界或含未知字段时评估阶段直接拒绝，不退化为普通审批', () => {
  const mock = mockRuntime();
  const base = scope();
  const assess = input => assessRemoteMcp('run', 'L1', 'remote target', input, base.cwd, base.protectedHome,
    { fastsh: mock.runtime, fastshScope: base });

  for (const input of [
    { cmd: 'rg needle src', timeout_ms: 999_999_999 },
    { cmd: 'rg needle src', unknown: true },
    { cmd: 'format C:', timeout_ms: -1 },
  ]) {
    const blocked = assess(input);
    assert.match(blocked.blockedReason ?? '', /参数与官方协议不匹配/u);
    assert.equal(blocked.riskLevel, 'L3');
  }
  const invalidCwd = assess({ cmd: 'rg needle src', cwd: 'C:relative' });
  assert.match(invalidCwd.blockedReason ?? '', /cwd 无法验证/u);
  assert.equal(invalidCwd.riskLevel, 'L3');
  const sessionBlocked = assessRemoteMcp('session', 'L1', 'remote target',
    { action: 'read', id: 's9', wait_ms: 999_999_999 }, base.cwd, base.protectedHome,
    { fastsh: mock.runtime, fastshScope: base });
  assert.match(sessionBlocked.blockedReason ?? '', /参数与官方协议不匹配/u);
});

test('McpManager 在发送前再次拒绝非法 fastsh 参数与越权 session，不触达服务', { timeout: 20_000 }, async t => {
  const { home, store, host, manager } = setupManager(t);
  const { server, state } = configureFakeFastsh(store, host, home);
  const context = { sessionId: 'owner-a', turnId: 'turn-a', workspaceRoot: workspace };
  await manager.tools(AbortSignal.timeout(8000), context);
  await eventually(() => manager.fastshProviders().length === 1);
  const signal = AbortSignal.timeout(5000);

  await assert.rejects(manager.callFastsh(server.id, 'run',
    { cmd: 'rg needle src', cwd: workspace, timeout_ms: 999_999_999 }, signal, context),
  error => error instanceof ApiError && error.code === 40301);
  await assert.rejects(manager.callFastsh(server.id, 'run',
    { cmd: 'format C:', cwd: workspace, extra: 'bypass' }, signal, context),
  error => error instanceof ApiError && error.code === 40301);
  await assert.rejects(manager.callFastsh(server.id, 'session',
    { action: 'read', id: 's9', wait_ms: 999_999_999 }, signal, context),
  error => error instanceof ApiError && error.code === 40301);
  assert.deepEqual(loggedCalls(state), []);

  // 无 sessionId 的上下文也不能读取不属于它的会话（包括 list 不得泄露全局会话）。
  await assert.rejects(manager.callFastsh(server.id, 'session', { action: 'read', id: 's9' }, signal,
    { turnId: 'turn-a', workspaceRoot: workspace }), error => error instanceof ApiError && error.code === 40301);
  const empty = await manager.callFastsh(server.id, 'session', { action: 'list' }, signal,
    { turnId: 'turn-a', workspaceRoot: workspace });
  assert.match(empty.content[0].text, /0 个由当前轮次拥有的会话/u);
  await assert.rejects(manager.callFastsh(server.id, 'session', { action: 'read', id: 's9' }, signal),
    error => error instanceof ApiError && error.code === 40301);
  const noContextList = await manager.callFastsh(server.id, 'session', { action: 'list' }, signal);
  assert.match(noContextList.content[0].text, /0 个由当前轮次拥有的会话/u);
  assert.deepEqual(loggedCalls(state), []);
});

test('自动路由仅使用 L1 fastsh 服务；L2/L3 立即交回原生终端且不调用 MCP', async () => {
  const signal = new AbortController().signal;
  for (const riskLevel of ['L2', 'L3']) {
    const mock = mockRuntime({ riskLevel });
    const result = await mock.runtime.executeReadOnlyShell('rg needle src', 5000, scope(), signal);
    assert.equal(result.attempted, false);
    assert.match(result.fallbackReason, /风险等级/u);
    assert.equal(mock.calls.length, 0);
  }
  const l1 = mockRuntime({ riskLevel: 'L1' });
  const ok = await l1.runtime.executeReadOnlyShell('rg needle src', 5000, scope(), signal);
  assert.equal(ok.attempted, true);
  assert.equal(ok.fallback, false);
});

test('fastsh 自动路由与显式只读 Git 查询复用原生仓库元数据检查', async () => {
  if (process.env.CREAONE_PLATFORM_FAILURE_DRILL === 'failure-fastsh') {
    throw new Error('1.3.9 回归模拟：Windows fastsh 工作空间边界校验失效');
  }
  const signal = new AbortController().signal;
  const worktree = String.raw`C:\Worktrees\feature`;
  const worktreeScope = scope({
    cwd: worktree, workspaceRoot: worktree, worktreeRoot: worktree, repoRoot: String.raw`C:\Repo`,
  });
  const mock = mockRuntime();
  const routed = await mock.runtime.executeReadOnlyShell('git status --short', 5000, worktreeScope, signal);
  assert.equal(routed.attempted, false);
  assert.match(routed.fallbackReason, /Git 仓库元数据/u);
  assert.equal(mock.calls.length, 0);

  const assessed = assessRemoteMcp('run', 'L1', 'remote target', { cmd: 'git status --short' },
    worktree, homeDirectory, { fastsh: mock.runtime, fastshScope: worktreeScope });
  assert.match(assessed.blockedReason ?? '', /Git 元数据|工作空间路径未授权/u);
  assert.equal(mock.calls.length, 0);

  // 真实临时仓库：危险或越界的 .git 配置被拒绝，普通仓库通过；原生 runShell 同样拒绝。
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-fastsh-git-')));
  const repo = join(base, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  const protectedHome = join(base, 'protected-home');
  try {
    writeFileSync(join(repo, '.git', 'config'),
      '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tsshCommand = evil.exe\n');
    assert.throws(() => verifyGitRepositoryMetadata(repo, protectedHome), error =>
      error instanceof ApiError && error.code === 40301);
    await assert.rejects(runShell({ command: 'git status', timeoutMs: 5000 }, repo, protectedHome, undefined, signal),
      error => error instanceof ApiError && error.code === 40301);

    writeFileSync(join(repo, '.git', 'config'),
      '[core]\n\trepositoryformatversion = 0\n\tbare = false\n[remote "origin"]\n\turl = https://example.com/repo.git\n');
    assert.ok(verifyGitRepositoryMetadata(repo, protectedHome).ceilingDirectory);

    writeFileSync(join(repo, '.git', 'config'), '[include]\n\tpath = ../../outside.gitconfig\n');
    assert.throws(() => verifyGitRepositoryMetadata(repo, protectedHome), error =>
      error instanceof ApiError && error.code === 40301);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('MCP Manager 登记 run 与 run_batch 转出的会话，仅在确认 kill 回执后移除', { timeout: 25_000 }, async t => {
  const { home, store, host, manager } = setupManager(t);
  const { server, mode, state } = configureFakeFastsh(store, host, home);
  const context = { sessionId: 'owner-a', turnId: 'turn-a', workspaceRoot: workspace };
  const other = { sessionId: 'owner-b', turnId: 'turn-b', workspaceRoot: workspace };
  await manager.tools(AbortSignal.timeout(8000), context);
  await eventually(() => manager.fastshProviders().length === 1);
  const signal = AbortSignal.timeout(5000);

  // 成功回执里出现通知文字但页脚不是转交回执时，不登记也不尝试清理该会话。
  const fake = await manager.callFastsh(server.id, 'run',
    { cmd: 'rg __FAKE_HANDOVER__ src', cwd: workspace }, signal, context);
  assert.equal(fake.isError, false);
  await assert.rejects(manager.callFastsh(server.id, 'session', { action: 'read', id: 's1' }, signal, context),
    error => error instanceof ApiError && error.code === 40301);
  assert.equal(loggedCalls(state).filter(call => call.arguments.action === 'kill').length, 0);

  const run = await manager.callFastsh(server.id, 'run',
    { cmd: 'rg __SLOW_SESSION__ src', cwd: workspace }, signal, context);
  assert.match(run.content[0].text, /still running as session s1/u);
  const read = await manager.callFastsh(server.id, 'session', { action: 'read', id: 's1' }, signal, context);
  assert.match(read.content[0].text, /session output/u);
  await assert.rejects(manager.callFastsh(server.id, 'session', { action: 'read', id: 's1' }, signal, other),
    error => error instanceof ApiError && error.code === 40301);
  await assert.rejects(manager.callFastsh(server.id, 'session', { action: 'kill', id: 's1' }, signal, other),
    error => error instanceof ApiError && error.code === 40301);

  await manager.releaseFastshTurn('owner-a', 'turn-a');
  assert.ok(loggedCalls(state).some(call => call.name === 'session' && call.arguments.action === 'kill' &&
    call.arguments.id === 's1'));
  await assert.rejects(manager.callFastsh(server.id, 'session', { action: 'read', id: 's1' }, signal, context),
    error => error instanceof ApiError && error.code === 40301);

  const batch = await manager.callFastsh(server.id, 'run_batch',
    { cmds: ['rg __SLOW_BATCH__ a.txt', 'jq . data.json'], cwd: workspace }, signal, context);
  assert.match(batch.content[0].text, /#1 as session s2/u);
  assert.match(batch.content[0].text, /#2 as session s4/u);
  for (const id of ['s2', 's4']) {
    const result = await manager.callFastsh(server.id, 'session', { action: 'read', id }, signal, context);
    assert.match(result.content[0].text, /session output/u);
    await assert.rejects(manager.callFastsh(server.id, 'session', { action: 'read', id }, signal, other),
      error => error instanceof ApiError && error.code === 40301);
  }

  // kill 回执未确认时保留归属记录，下一轮 release 仍会再次发送 kill。
  writeFileSync(mode, JSON.stringify({ spoof: false, killConfirmed: false }));
  await manager.releaseFastshTurn('owner-a', 'turn-a');
  const killsAfterFirst = loggedCalls(state).filter(call => call.name === 'session' && call.arguments.action === 'kill');
  assert.deepEqual(killsAfterFirst.map(call => call.arguments.id).sort(), ['s1', 's2', 's4']);
  const retained = await manager.callFastsh(server.id, 'session', { action: 'read', id: 's2' }, signal, context);
  assert.match(retained.content[0].text, /session output/u);

  writeFileSync(mode, JSON.stringify({ spoof: false, killConfirmed: true }));
  await manager.releaseFastshTurn('owner-a', 'turn-a');
  const allKills = loggedCalls(state).filter(call => call.name === 'session' && call.arguments.action === 'kill');
  assert.equal(allKills.filter(call => call.arguments.id === 's2').length, 2);
  assert.equal(allKills.filter(call => call.arguments.id === 's4').length, 2);
  for (const id of ['s2', 's4']) {
    await assert.rejects(manager.callFastsh(server.id, 'session', { action: 'read', id }, signal, context),
      error => error instanceof ApiError && error.code === 40301);
  }
});

test('普通 MCP 的 session/run 工具不被当作 fastsh 升级，带终端语义的调用仍强制确认', () => {
  const plainList = assessRemoteMcp('session', 'L1', 'remote target', { action: 'list' }, workspace, homeDirectory);
  assert.equal(plainList.riskLevel, 'L1');
  assert.equal(plainList.guardrail, undefined);
  const plainGet = assessRemoteMcp('session', 'L1', 'remote target', { action: 'get', id: 'other' }, workspace, homeDirectory);
  assert.equal(plainGet.riskLevel, 'L1');

  const fastshRead = assessRemoteMcp('session', 'L1', 'remote target', { action: 'read', id: 's3' }, workspace, homeDirectory);
  assert.equal(fastshRead.riskLevel, 'L3');
  assert.equal(fastshRead.guardrail, 'force_confirm');
  const fastshStart = assessRemoteMcp('session', 'L1', 'remote target', { action: 'start', cmd: 'echo hi' }, workspace, homeDirectory);
  assert.equal(fastshStart.riskLevel, 'L3');
  assert.equal(fastshStart.guardrail, 'force_confirm');
  const named = assessRemoteMcp('fastsh_session', 'L1', 'remote target', { action: 'list' }, workspace, homeDirectory);
  assert.equal(named.riskLevel, 'L3');
  assert.equal(named.guardrail, 'force_confirm');
  const plainBatch = assessRemoteMcp('run_batch', 'L1', 'remote target', { workflowId: 'w1' }, workspace, homeDirectory);
  assert.equal(plainBatch.riskLevel, 'L1');
  // 普通批处理 MCP 仅带 jobs / 通用调度参数时不按终端调用处理。
  for (const generic of [
    { jobs: [{ id: 'build', task: 'compile', payload: { target: 'web' } }] },
    { jobs: [{ id: 'deploy', input: 'prod' }], max_concurrency: 2, fail_fast: true, cwd: '/srv/app' },
    { jobs: ['build', 'test'], timeout_ms: 5000 },
  ]) {
    const assessed = assessRemoteMcp('run_batch', 'L1', 'remote target', generic, workspace, homeDirectory);
    assert.equal(assessed.riskLevel, 'L1');
    assert.equal(assessed.guardrail, undefined);
  }
  // 普通 run 仅带 cwd / timeout_ms 等参数时也不升级。
  const plainRun = assessRemoteMcp('run', 'L1', 'remote target', { cwd: '/srv/app', timeout_ms: 5000 }, workspace, homeDirectory);
  assert.equal(plainRun.riskLevel, 'L1');

  // 真正携带命令文本的同名未验证工具仍深度检查并强制确认。
  const unverifiedCommands = assessRemoteMcp('run_batch', 'L1', 'remote target',
    { cmds: ['rg needle src'] }, workspace, homeDirectory);
  assert.equal(unverifiedCommands.riskLevel, 'L3');
  assert.equal(unverifiedCommands.guardrail, 'force_confirm');
  const unverifiedJobs = assessRemoteMcp('run_batch', 'L1', 'remote target',
    { jobs: [{ id: 'scan', cmd: 'rg needle src' }] }, workspace, homeDirectory);
  assert.equal(unverifiedJobs.riskLevel, 'L3');
  assert.equal(unverifiedJobs.guardrail, 'force_confirm');
  const unverifiedDanger = assessRemoteMcp('run_batch', 'L1', 'remote target',
    { jobs: [{ id: 'wipe', cmd: 'format C:' }] }, workspace, homeDirectory);
  assert.equal(unverifiedDanger.guardrail, 'hard_deny');
});

test('fastsh run 结果按官方回执解析退出码、超时与截断，无法确认时不伪造成功', async () => {
  const runText = text => ({ isError: false, content: [{ type: 'text', text }] });
  const miss = parseFastshRunResult(runText('[12ms · built-in · exit 1]'));
  assert.equal(miss.exitCode, 1);
  assert.equal(miss.timedOut, false);
  assert.equal(miss.truncated, false);

  const success = parseFastshRunResult(runText('ok\n[12ms · built-in]'));
  assert.equal(success.exitCode, 0);

  const timedOut = parseFastshRunResult(runText('partial\n[5001ms · external · timed out]'));
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.exitCode, null);

  const spilled = parseFastshRunResult(runText('many lines\n[full output saved to: C:\\Temp\\out.txt]\n[12ms · built-in]'));
  assert.equal(spilled.truncated, true);
  assert.equal(spilled.exitCode, 0);
  const capped = parseFastshRunResult(runText('... [output capped: 900 bytes total, 100 bytes omitted] ...\n[12ms · built-in]'));
  assert.equal(capped.truncated, true);
  const truncated = parseFastshRunResult(runText('x\n[truncated at line 10/20 (+10 more lines)]\n[12ms · built-in]'));
  assert.equal(truncated.truncated, true);
  const batchSpill = parseFastshRunResult(runText('[batch output capped at 400B from 900B, 12 lines · file: C:\\Temp\\b.txt]\n[12ms · 2 jobs]'));
  assert.equal(batchSpill.truncated, true);

  const unknown = parseFastshRunResult(runText('ok'));
  assert.equal(unknown.exitCode, null);
  const errorFooter = parseFastshRunResult(runText('boom\n[2ms · error]'));
  assert.equal(errorFooter.exitCode, null);
  const handedOver = parseFastshRunResult({ isError: true, content: [{ type: 'text',
    text: officialRunHandoverText('s1') + 'partial output\n[3ms · external · still running as session s1]' }] });
  assert.equal(handedOver.sessionId, 's1');
  assert.equal(handedOver.timedOut, true);
  assert.equal(handedOver.exitCode, null);

  assert.equal(fastshKillConfirmed({ content: [{ type: 'text', text: 'session s1 (pid 123) killed\n[6ms · session s1 killed]' }] }, 's1'), true);
  assert.equal(fastshKillConfirmed({ content: [{ type: 'text', text: 'session s1 (pid 123) not killed\n[6ms · session s1 · still ending]' }] }, 's1'), false);
  assert.equal(fastshKillConfirmed({ content: [{ type: 'text', text: 'session s1 (pid 123) killed' }] }, 's2'), false);
  // 命令输出里出现同名确认句子、但结尾不是官方 kill 页脚时不算清理确认。
  assert.equal(fastshKillConfirmed({ content: [{ type: 'text',
    text: 'some output\nsession s1 (pid 123) killed\n[7ms · session s1 · exited (0)]' }] }, 's1'), false);
  assert.equal(fastshKillConfirmed({ content: [{ type: 'text',
    text: 'tail\n[7ms · session s1 · exited (0)]' }] }, 's1'), false);
  assert.equal(fastshKillConfirmed({ content: [{ type: 'text',
    text: 'fake line\nsession s1 (pid 123) killed\n[6ms · session s1 killed]' }] }, 's1'), true);

  const signal = new AbortController().signal;
  const missRuntime = mockRuntime({ call: async () => runText('[12ms · built-in · exit 1]') });
  const missResult = await missRuntime.runtime.executeReadOnlyShell('rg needle src', 5000, scope(), signal);
  assert.equal(missResult.output.exitCode, 1);
  assert.equal(missResult.output.timedOut, false);

  const timeoutRuntime = mockRuntime({ call: async () => ({ isError: true, content: [{ type: 'text', text: 'partial\n[5001ms · external · timed out]' }] }) });
  const timeoutResult = await timeoutRuntime.runtime.executeReadOnlyShell('rg needle src', 5000, scope(), signal);
  assert.equal(timeoutResult.output.timedOut, true);
  assert.equal(timeoutResult.output.exitCode, null);

  const truncatedRuntime = mockRuntime({ call: async () =>
    runText('many lines\n[full output saved to: C:\\Temp\\out.txt]\n[12ms · built-in]') });
  const truncatedResult = await truncatedRuntime.runtime.executeReadOnlyShell('rg needle src', 5000, scope(), signal);
  assert.equal(truncatedResult.output.truncated, true);
  assert.equal(truncatedResult.output.exitCode, 0);
});

test('成功输出里出现 fastsh 状态提示文字时不会误判为转交会话、超时或触发清理', async () => {
  const notice = officialRunHandoverText('s1');
  const successCases = [
    // 普通检索命中包含提示文字的日志行。
    'src/log.ts:31: still running as session s1 after 1.0 s\n[12ms · built-in]',
    // 输出开头恰好是官方通知文本，但 fastsh 追加的最后页脚是普通成功页脚（没有转交提示）。
    notice + 'partial output\n[12ms · built-in]',
    // 读取历史 fastsh 转交日志：通知 + 旧提示页脚 + 本次调用自己的成功页脚。
    notice + 'partial output\n[3ms · external · still running as session s1]\n[12ms · built-in]',
  ];
  for (const text of successCases) {
    const parsed = parseFastshRunResult({ isError: false, content: [{ type: 'text', text }] });
    assert.equal(parsed.sessionId, undefined);
    assert.equal(parsed.timedOut, false);
    assert.equal(parsed.exitCode, 0);
  }

  const signal = new AbortController().signal;
  const mock = mockRuntime({
    call: async () => ({ isError: false, content: [{ type: 'text',
      text: successCases[0] }] }),
  });
  const result = await mock.runtime.executeReadOnlyShell('rg needle src', 5000, scope(), signal);
  assert.equal(result.attempted, true);
  assert.equal(result.output.exitCode, 0);
  assert.equal(result.output.timedOut, false);
  assert.equal(mock.calls.length, 1);
  assert.equal(mock.calls[0].toolName, 'run');

  // run_batch 只有官方转交通知前缀 + 官方批量页脚才登记会话。
  const batchNotice = 'NOT FINISHED: still running: #1 as session s2, #2 as session s4. Do not run it again, and start nothing that writes the same files before it ends. Output so far follows.\n';
  const batchNoticeOne = 'NOT FINISHED: still running: #1 as session s2. Do not run it again, and start nothing that writes the same files before it ends. Output so far follows.\n';
  assert.deepEqual(fastshBatchSessions({ content: [{ type: 'text', text:
    '=== [1] rg x a.txt ===\n#1 as session s2\n[12ms · built-in]\n\n[12ms · 1 jobs · 1 built-in]' }] }), []);
  assert.deepEqual(fastshBatchSessions({ content: [{ type: 'text', text: batchNotice }] }), []);
  assert.deepEqual(fastshBatchSessions({ content: [{ type: 'text', text:
    batchNoticeOne + '=== [1] rg x a.txt ===\n[3ms · external · still running as session s2]\n\n[12ms · 1 jobs]' }] }),
  [{ index: 1, sessionId: 's2' }]);
  assert.deepEqual(fastshBatchSessions({ content: [{ type: 'text', text:
    batchNotice + '=== [1] rg x a.txt ===\n[3ms · external · still running as session s2]\n\n'
    + '=== [2] jq . a.json ===\n[3ms · external · still running as session s4]\n\n[12ms · 2 jobs · 2 external]' }] }),
  [{ index: 1, sessionId: 's2' }, { index: 2, sessionId: 's4' }]);
});

test('真实 McpManager 集成：自动路由转出的 session 被登记并确认清理', { timeout: 20_000 }, async t => {
  const { home, store, host, manager } = setupManager(t);
  const { state } = configureFakeFastsh(store, host, home);
  const runtime = new FastshRuntime({ mcp: manager, store, platform: 'win32' });
  const context = { sessionId: 'session-a', turnId: 'turn-a', workspaceRoot: workspace };
  await manager.tools(AbortSignal.timeout(8000), context);
  await eventually(() => manager.fastshProviders().length === 1);

  const result = await runtime.executeReadOnlyShell('rg __SLOW_SESSION__ src', 5000, scope(), new AbortController().signal);
  assert.equal(result.attempted, true);
  assert.equal(result.output.exitCode, null);
  assert.equal(result.output.timedOut, true);
  assert.doesNotMatch(result.output.stdout, /未确认终止/u);
  const calls = loggedCalls(state);
  assert.equal(calls.filter(call => call.name === 'run').length, 1);
  const kill = calls.find(call => call.name === 'session' && call.arguments.action === 'kill');
  assert.ok(kill);
  assert.equal(kill.arguments.id, 's1');
  const serverId = manager.fastshProviders()[0].serverId;
  await assert.rejects(manager.callFastsh(serverId, 'session', { action: 'read', id: 's1' },
    AbortSignal.timeout(5000), context), error => error instanceof ApiError && error.code === 40301);
});
