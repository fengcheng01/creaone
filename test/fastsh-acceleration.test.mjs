import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  countFastshCommands, extractFastshRootConfiguration, fastshBatchOutcome, fastshReportedDurationMs, identifyFastshTools,
  isWindowsPathWithin, normalizeFastshInput, normalizeWindowsPath, parseFastshToolCall,
} from '../src/tools/fastsh-protocol.ts';
import { McpManager } from '../src/tools/mcp-manager.ts';
import { fastshReadOnlyEligibility } from '../src/tools/shell-tool.ts';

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

function fakeProvider(root = { kind: 'none' }) {
  return { serverId: 'fastsh-test', serverName: '与 fastsh 名称无关', root, tools: officialTools() };
}

function mockRuntime(options = {}) {
  let enabled = options.enabled ?? true;
  const calls = [];
  const providers = options.providers ?? [fakeProvider(options.root)];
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

test('自动查询意外转成后台 session 时立即 kill，并保留原执行失败结果', async () => {
  const mock = mockRuntime({
    call: async (serverId, toolName) => toolName === 'run'
      ? { isError: true, content: [{ type: 'text', text: 'NOT FINISHED: still running as session s1' }] }
      : { isError: false, content: [{ type: 'text', text: 'killed' }] },
  });
  const result = await mock.runtime.executeReadOnlyShell('rg needle src', 5000, scope(), new AbortController().signal);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(result.output.exitCode, 1);
  assert.equal(mock.calls[0].toolName, 'run');
  assert.equal(mock.calls[1].toolName, 'session');
  assert.deepEqual(mock.calls[1].args, { action: 'kill', id: 's1' });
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
