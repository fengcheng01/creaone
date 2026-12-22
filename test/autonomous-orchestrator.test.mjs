import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  AutonomousSlots, autonomousPool, buildAutonomousGuidance, effectiveCollaborationMode, findOutOfScopeFiles, normalizeFileScope,
  operationFingerprint, pathKey, scopeOverlaps, SESSION_WORKER_LIMIT,
} from '../src/runtime/autonomous-collaboration.ts';
import { OrchestratorEngine } from '../src/runtime/orchestrator.ts';
import { PermissionGate } from '../src/runtime/permission-gate.ts';
import { DEFAULT_AUTONOMOUS_COLLABORATION_CONFIG, freezeAutonomousSnapshot, resolveAutonomousConfig } from '../src/shared/orchestration-profile.ts';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { Store } from '../src/storage/db.ts';

const snapshot = (overrides = {}) => freezeAutonomousSnapshot({ ...DEFAULT_AUTONOMOUS_COLLABORATION_CONFIG, ...overrides },
  overrides.mode, '2026-12-22T00:00:00.000Z');
const info = (id, extra = {}) => ({
  id, name: id, available: true, authenticated: true, version: null, executablePath: null, configuredPath: '', defaultModel: '',
  reason: null, models: [], checkedAt: '2026-12-22T00:00:00.000Z', capabilities: { canBeMaster: true, canInjectMcp: true }, ...extra,
});
// Windows 与 macOS 默认文件系统不区分大小写，范围比较按小写折叠。
const caseFolded = process.platform === 'win32' || process.platform === 'darwin';

function tempHome(t, prefix) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

/** 带初始提交的 Git 仓库，仓库根即工作区根。 */
function gitRepo(home, files = { 'README.md': 'hello\n' }) {
  const repo = join(home, 'repo');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['-C', repo, 'init', '-q']);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(repo, path, '..'), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', ['-C', repo, '-c', 'user.name=T', '-c', 'user.email=t@t.local', 'commit', '-qm', 'init']);
  return repo;
}

const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(condition, timeoutMs = 10_000) {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('等待条件超时');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('冻结快照与默认配置：显式模式覆盖默认模式，旧档案缺省时填充默认值', () => {
  const config = { ...DEFAULT_AUTONOMOUS_COLLABORATION_CONFIG, defaultMode: 'parallel', maxConcurrency: 2 };
  const frozen = freezeAutonomousSnapshot(config, 'single', '2026-12-22T00:00:00.000Z');
  assert.deepEqual(frozen, { mode: 'single', harnessPolicy: 'auto_all', enabledHarnesses: [], maxConcurrency: 2,
    preferWorktreeForWrites: true, frozenAt: '2026-12-22T00:00:00.000Z' });
  assert.equal(freezeAutonomousSnapshot(config, undefined, 'x').mode, 'parallel');
  assert.deepEqual(resolveAutonomousConfig({}), DEFAULT_AUTONOMOUS_COLLABORATION_CONFIG);
  assert.equal(resolveAutonomousConfig({ autonomous: { maxConcurrency: 1 } }).maxConcurrency, 1);
  assert.equal(resolveAutonomousConfig({ autonomous: { maxConcurrency: 1 } }).defaultMode, 'auto');
});

test('存储：档案缺省时填充自主协同默认值，嵌套配置按字段合并，旧任务记录读出新列的默认值', t => {
  const home = tempHome(t, 'creaone-profile-store-');
  const store = new Store(join(home, 'data'));
  t.after(() => store.close());
  assert.deepEqual(store.orchestrationProfile().autonomous, DEFAULT_AUTONOMOUS_COLLABORATION_CONFIG);
  store.run("INSERT INTO app_settings VALUES ('orchestration_profile',?)", JSON.stringify({ ...store.orchestrationProfile(), autonomous: undefined }));
  assert.deepEqual(store.orchestrationProfile().autonomous, DEFAULT_AUTONOMOUS_COLLABORATION_CONFIG, '升级前的档案读取时补默认值');
  const patched = store.patchOrchestrationProfile({ autonomous: { harnessPolicy: 'manual', enabledHarnesses: ['codex'], maxConcurrency: 2 } });
  assert.deepEqual(patched.autonomous, { defaultMode: 'auto', harnessPolicy: 'manual', enabledHarnesses: ['codex'], maxConcurrency: 2, preferWorktreeForWrites: true });
  assert.deepEqual(store.patchOrchestrationProfile({ autonomous: { defaultMode: 'parallel' } }).autonomous,
    { ...patched.autonomous, defaultMode: 'parallel' }, '未提交的字段保持原值');
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const task = store.createAgentTask({ id: 'legacy', sessionId, parentTurnId: 'turn', masterHarness: 'codex', workerHarness: 'codex',
    role: '旧任务', taskPrompt: 'x', mode: 'read_only', modelId: '' });
  assert.equal(task.approvalCount, 0);
  assert.equal(task.usage, undefined);
  assert.equal(task.fileScope, undefined);
  assert.equal(task.outOfScopeFiles, undefined);
  assert.equal(task.denialReason, undefined);
  const updated = store.updateAgentTask('legacy', { approvalCount: 2, denialReason: 'user_denied', usage: { inputTokens: 3, calls: 1 },
    fileScope: ['src'], outOfScopeFiles: ['lib/a.ts'] });
  assert.deepEqual({ approvalCount: updated.approvalCount, denialReason: updated.denialReason, usage: updated.usage,
    fileScope: updated.fileScope, outOfScopeFiles: updated.outOfScopeFiles },
  { approvalCount: 2, denialReason: 'user_denied', usage: { inputTokens: 3, calls: 1 }, fileScope: ['src'], outOfScopeFiles: ['lib/a.ts'] });
  assert.deepEqual(store.createAgentTask({ id: 'scoped', sessionId, parentTurnId: 'turn', masterHarness: 'codex', workerHarness: 'codex',
    role: '新任务', taskPrompt: 'x', mode: 'read_only', modelId: '', fileScope: ['a', 'b'] }).fileScope, ['a', 'b']);
});

test('引擎池：手动策略严格按列表过滤，空列表即没有任何可派单引擎并降级为单 Agent', () => {
  const agents = [info('codex'), info('claude-code', { available: false }), info('creaone-native')];
  assert.deepEqual(autonomousPool(snapshot(), agents).map(agent => agent.id), ['codex', 'creaone-native']);
  const manual = snapshot({ harnessPolicy: 'manual', enabledHarnesses: ['claude-code', 'codex'] });
  assert.deepEqual(autonomousPool(manual, agents).map(agent => agent.id), ['codex'], '未就绪的引擎即使被勾选也不可用');
  assert.deepEqual(autonomousPool(snapshot({ harnessPolicy: 'manual', enabledHarnesses: [] }), agents), []);
  assert.equal(effectiveCollaborationMode(snapshot({ harnessPolicy: 'manual', enabledHarnesses: [] }), []), 'single');
  assert.equal(effectiveCollaborationMode(snapshot(), []), 'auto', '自动策略不以可能过期的缓存为由降级，由主 Agent 用 list_agents 核对');
  assert.equal(effectiveCollaborationMode(snapshot({ harnessPolicy: 'manual', enabledHarnesses: ['codex'] }), []), 'single', '手动选择的引擎全部未就绪');
  assert.equal(effectiveCollaborationMode(snapshot({ harnessPolicy: 'manual', enabledHarnesses: ['codex'] }), [], false), 'auto', '没有任何缓存记录时不做未就绪判断');
  assert.equal(effectiveCollaborationMode(snapshot(), agents), 'auto');
  assert.equal(effectiveCollaborationMode(snapshot({ mode: 'single' }), agents), 'single');
  const writable = autonomousPool(snapshot(), [info('omp', { capabilities: { canBeMaster: true, canInjectMcp: true, supportsWriteWorker: false } }),
    info('bypass', { capabilities: { canBeMaster: true, canInjectMcp: true, writesBypassApproval: true } })]);
  assert.deepEqual(writable.map(agent => [agent.id, agent.canWriteWorker, agent.enabledForAutonomous]),
    [['omp', false, true], ['bypass', false, true]]);
});

test('自主协同指引：单 Agent 不鼓励派单，auto 与 parallel 策略不同，总长度受控', () => {
  const pool = autonomousPool(snapshot(), [info('codex'), info('creaone-native', { capabilities: { canBeMaster: true, canInjectMcp: true, supportsWriteWorker: false } })]);
  const single = buildAutonomousGuidance(snapshot({ mode: 'single' }), pool);
  assert.match(single, /单 Agent/u);
  assert.match(buildAutonomousGuidance(snapshot({ harnessPolicy: 'manual', enabledHarnesses: [] }), []), /没有选择任何可用的派单引擎/u);
  assert.match(buildAutonomousGuidance(snapshot({ harnessPolicy: 'manual', enabledHarnesses: ['codex'] }), []),
    /单 Agent 模式：手动选择的引擎当前都未就绪/u);
  // 自动策略下即使缓存里没有就绪引擎也不降级：指引照常给出策略，并如实列出 0 个可派单引擎。
  const emptyAuto = buildAutonomousGuidance(snapshot(), []);
  assert.doesNotMatch(emptyAuto, /单 Agent 模式/u);
  assert.match(emptyAuto, /可派单引擎 0 个/u);
  assert.equal(effectiveCollaborationMode(snapshot(), [], false), 'auto');
  const auto = buildAutonomousGuidance(snapshot(), pool);
  const parallel = buildAutonomousGuidance(snapshot({ mode: 'parallel', maxConcurrency: 3 }), pool);
  assert.match(auto, /自主决定是否派单/u);
  assert.doesNotMatch(auto, /优先并行/u);
  assert.match(parallel, /本轮优先并行.*2-3 个 Worker/u);
  assert.match(auto, /codex（可写\+审批）、creaone-native（仅只读）/u);
  assert.match(auto, /并发上限 4/u);
  assert.match(auto, /派单成功不等于完成/u);
  assert.match(auto, /用户明确拒绝过的操作严禁改派/u);
  assert.ok(auto.length <= 700 && parallel.length <= 700, `指引过长：${auto.length}`);
  assert.equal(buildAutonomousGuidance(snapshot(), pool, 1), '', 'Worker 深度不注入派单指引');
});

test('fileScope 规范化：相对/绝对路径、上级跳转、符号链接、越界拒绝与大小写口径', t => {
  const home = tempHome(t, 'creaone-scope-');
  const workspaceRoot = join(home, 'ws');
  const linkTarget = join(workspaceRoot, 'shared');
  mkdirSync(linkTarget, { recursive: true });
  symlinkSync(linkTarget, join(workspaceRoot, 'alias'));
  const roots = { workspaceRoot, repoRoot: workspaceRoot };
  assert.deepEqual(normalizeFileScope(['src/a', './src/b/', 'src/../lib/c', workspaceRoot + '/docs'], roots),
    ['src/a', 'src/b', 'lib/c', 'docs']);
  assert.deepEqual(normalizeFileScope(['alias/x.ts'], roots), ['shared/x.ts'], '符号链接按真实路径解析');
  assert.deepEqual(normalizeFileScope(['.'], roots), [''], '工作区根本身用空串表示');
  assert.throws(() => normalizeFileScope(['../outside'], roots), error => error.code === 40301 && /超出工作区范围/u.test(error.message));
  assert.throws(() => normalizeFileScope([join(home, 'other')], roots), { code: 40301 });
  assert.throws(() => normalizeFileScope(['  '], roots), { code: 40001 });
  // 仓库是工作区的上级（monorepo 子目录）：范围按仓库相对路径表达，与真实 Diff 口径一致。
  const repo = join(home, 'mono');
  mkdirSync(join(repo, 'packages', 'app'), { recursive: true });
  assert.deepEqual(normalizeFileScope(['src'], { workspaceRoot: join(repo, 'packages', 'app'), repoRoot: repo }), ['packages/app/src']);
  assert.equal(pathKey('A/B') === pathKey('a/b'), caseFolded);
});

test('越界匹配与范围重叠：目录前缀命中、大小写折叠、空范围不过滤', () => {
  assert.deepEqual(findOutOfScopeFiles(['src/a.ts', 'src/sub/b.ts', 'lib/c.ts'], ['src']), ['lib/c.ts']);
  assert.deepEqual(findOutOfScopeFiles(['lib/c.ts'], ['']), [], '声明工作区根时全部在范围内');
  assert.deepEqual(findOutOfScopeFiles(['anything'], undefined), [], '未声明范围时不做越界判定');
  assert.deepEqual(findOutOfScopeFiles(['SRC/A.ts'], ['src']), caseFolded ? [] : ['SRC/A.ts']);
  assert.equal(scopeOverlaps(['src/a'], ['src/abc']), undefined, '前缀相同的兄弟目录不算重叠');
  assert.deepEqual(scopeOverlaps(['src/a/x.ts'], ['src/a']), { left: 'src/a/x.ts', right: 'src/a' });
  assert.deepEqual(scopeOverlaps(['SRC/A'], ['src/a/b']), caseFolded ? { left: 'SRC/A', right: 'src/a/b' } : undefined);
  assert.equal(scopeOverlaps(['src'], ['lib']), undefined);
  assert.equal(operationFingerprint('run_shell', 'rm  -rf build'), operationFingerprint('run_shell', 'rm -rf   build'));
  assert.notEqual(operationFingerprint('run_shell', 'rm -rf build'), operationFingerprint('run_shell', 'rm -rf dist'));
  assert.equal(operationFingerprint('write_file', undefined, ['b', 'a']), operationFingerprint('write_file', undefined, ['a', 'b']));
});

test('并发名额：Worker 与子代理共用上限，FIFO 移交，中止的等待者不占名额', async () => {
  const slots = new AutonomousSlots(4);
  assert.equal(slots.limit(snapshot({ maxConcurrency: 9 })), SESSION_WORKER_LIMIT, '不能超过会话级硬上限');
  assert.equal(slots.tryAcquire('s', 't1', 2), true);
  assert.equal(slots.tryAcquire('s', 't1', 2), true);
  assert.equal(slots.tryAcquire('s', 't1', 2), false, '同一轮超过冻结上限后不再放行');
  assert.equal(slots.tryAcquire('s', 't2', 2), true, '不同轮次各自计数');
  assert.equal(slots.held('s', 't1'), 2);
  const controller = new AbortController();
  const order = [];
  const first = slots.acquire('s', 't1', 2, controller.signal).then(release => { order.push('first'); return release; });
  const second = slots.acquire('s', 't1', 2, controller.signal).then(release => { order.push('second'); return release; });
  assert.equal(slots.waiting('s', 't1'), 2);
  await tick();
  assert.deepEqual(order, []);
  slots.release('s', 't1');
  const releaseFirst = await first;
  assert.deepEqual(order, ['first']);
  assert.equal(slots.held('s', 't1'), 2, '名额直接移交给等待者');
  controller.abort();
  await assert.rejects(second, error => error === controller.signal.reason);
  assert.equal(slots.waiting('s', 't1'), 0);
  releaseFirst();
  releaseFirst();
  assert.equal(slots.held('s', 't1'), 1, '重复释放不重复计数');
  slots.release('s', 't1');
  assert.equal(slots.held('s', 't1'), 0);
  assert.equal(slots.tryAcquire('s', 't3', 1), true);
  const pending = slots.acquire('s', 't3', 1, new AbortController().signal);
  slots.forget('s');
  await assert.rejects(pending, { code: 40301 });
});

test('single 模式硬禁用派单：入口返回 40301，list_agents 标注本轮不可派单', async t => {
  const home = tempHome(t, 'creaone-single-');
  const store = new Store(join(home, 'data'));
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  let runs = 0;
  const engine = new OrchestratorEngine({
    store, home: join(home, 'rt'), publish: () => {}, isMasterActive: () => true,
    registry: { list: async () => [info('codex'), info('claude-code', { authenticated: false })],
      get: () => ({ async run() { runs++; } }) },
  });
  t.after(async () => { await engine.close(); store.close(); });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const single = { sessionId, turnId: 'turn', masterHarness: 'codex', depth: 0,
    autonomousSnapshot: snapshot({ mode: 'single' }), collaborationMode: 'single' };
  assert.throws(() => engine.dispatchTask(single, { workerHarness: 'codex', role: '调研', taskPrompt: 'x' }),
    error => error.code === 40301 && /单 Agent 模式/u.test(error.message));
  assert.equal(runs, 0);
  assert.deepEqual(store.agentTasks(sessionId), []);
  const agents = await engine.listAgents(single);
  assert.deepEqual(agents.map(agent => [agent.id, agent.enabledForAutonomous, agent.canWriteWorker]),
    [['codex', false, true], ['claude-code', false, true]]);
  // 不带冻结快照的固定编排派单不受影响。
  engine.dispatchTask({ sessionId, turnId: 'pipeline', masterHarness: 'codex', depth: 0 },
    { workerHarness: 'codex', role: '调研', taskPrompt: 'x' });
  await until(() => runs === 1);
});

test('引擎策略：手动列表外的引擎被拒绝，空列表明确提示已降级；可写能力随列表标注', async t => {
  const home = tempHome(t, 'creaone-policy-');
  const store = new Store(join(home, 'data'));
  const engine = new OrchestratorEngine({
    store, home: join(home, 'rt'), publish: () => {}, isMasterActive: () => true,
    registry: { list: async () => [info('codex'), info('omp', { capabilities: { canBeMaster: true, canInjectMcp: true, supportsWriteWorker: false } })],
      get: () => ({ capabilities: {}, async run() {} }) },
  });
  t.after(async () => { await engine.close(); store.close(); });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const context = { sessionId, turnId: 'turn', masterHarness: 'codex', depth: 0 };
  const input = { workerHarness: 'codex', role: '调研', taskPrompt: 'x' };
  const manual = { ...context, autonomousSnapshot: snapshot({ harnessPolicy: 'manual', enabledHarnesses: ['claude-code'] }), collaborationMode: 'auto' };
  assert.throws(() => engine.dispatchTask(manual, input), error => error.code === 40301 && /不在本轮可用的引擎池内.*claude-code/u.test(error.message));
  const empty = { ...context, autonomousSnapshot: snapshot({ harnessPolicy: 'manual', enabledHarnesses: [] }), collaborationMode: 'auto' };
  assert.throws(() => engine.dispatchTask(empty, input), error => error.code === 40301 && /没有选择任何可用引擎.*单 Agent/u.test(error.message));
  const agents = await engine.listAgents(empty);
  assert.deepEqual(agents.map(agent => agent.enabledForAutonomous), [false, false]);
  assert.deepEqual((await engine.listAgents(manual)).map(agent => [agent.id, agent.canWriteWorker]), [['codex', true], ['omp', false]]);
  assert.deepEqual(store.agentTasks(sessionId), []);
});

test('写入任务必须声明 fileScope，并发写范围重叠时拒绝并指出冲突任务', async t => {
  const home = tempHome(t, 'creaone-overlap-');
  const store = new Store(join(home, 'data'));
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  const workspaceRoot = join(home, 'ws');
  mkdirSync(workspaceRoot);
  const workspace = store.createWorkspace({ name: 'ws', kind: 'coding', rootPath: workspaceRoot });
  const sessionId = store.createSession({ workspaceId: workspace.id }).id;
  const release = Promise.withResolvers();
  let runs = 0;
  const engine = new OrchestratorEngine({
    store, home: join(home, 'rt'), publish: () => {}, isMasterActive: () => true,
    acquireWorkspaceLock: async () => () => {},
    registry: { get: () => ({ async run() { runs++; await release.promise; } }) },
  });
  t.after(async () => { release.resolve(); await engine.close(); store.close(); });
  const context = { sessionId, turnId: 'turn', masterHarness: 'codex', depth: 0,
    autonomousSnapshot: snapshot(), collaborationMode: 'auto' };
  const write = { workerHarness: 'codex', mode: 'workspace_write', useWorktree: false, taskPrompt: 'x' };
  assert.throws(() => engine.dispatchTask(context, { ...write, role: '无范围' }), error => error.code === 40001 && /必须声明 fileScope/u.test(error.message));
  assert.throws(() => engine.dispatchTask(context, { ...write, role: '越界', fileScope: ['../elsewhere'] }), { code: 40301 });
  const first = engine.dispatchTask(context, { ...write, role: '后端接口', fileScope: ['src/api'] });
  await until(() => runs === 1);
  const conflicts = [['同目录改动', ['src/api/users.ts'], /与正在执行的写入任务「后端接口」的范围重叠.*请改为串行/u],
    ['父目录改动', ['src'], /范围重叠/u]];
  if (caseFolded) conflicts.push(['大小写变体', ['SRC/API/USERS.TS'], /范围重叠/u]);
  for (const [role, fileScope, pattern] of conflicts) {
    assert.throws(() => engine.dispatchTask(context, { ...write, role, fileScope }), error => error.code === 40901 && pattern.test(error.message), role);
  }
  // 范围不重叠的写入在 Git 仓库之外仍受“非 Git 目录同时只允许一个写 Worker”约束。
  assert.throws(() => engine.dispatchTask(context, { ...write, role: '文档', fileScope: ['docs'] }),
    error => error.code === 40901 && /非 Git 工作区同时只能有一个写入型 Worker/u.test(error.message));
  engine.dispatchTask(context, { workerHarness: 'codex', role: '只读分析', taskPrompt: 'x', fileScope: ['docs'] });
  await until(() => runs === 2);
  assert.deepEqual(engine.getTaskOutput(context, first.id).fileScope, ['src/api']);
  release.resolve();
  await engine.abortSessionTasks(sessionId);
});

test('依赖守卫：跨轮次拒绝、未结束与失败上游拒绝、独立 Worktree 写入未采纳前不放行、只读上游放行', async t => {
  const home = tempHome(t, 'creaone-deps-');
  const store = new Store(join(home, 'data'));
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const gate = Promise.withResolvers();
  const engine = new OrchestratorEngine({
    store, home: join(home, 'rt'), publish: () => {}, isMasterActive: () => true,
    registry: { get: () => ({ async run(request) {
      await new Promise(resolve => {
        request.signal.addEventListener('abort', resolve, { once: true });
        gate.promise.then(resolve);
      });
    } }) },
  });
  t.after(async () => { gate.resolve(); await engine.close(); store.close(); });
  const context = { sessionId, turnId: 'turn', masterHarness: 'codex', depth: 0,
    autonomousSnapshot: snapshot(), collaborationMode: 'auto' };
  const input = { workerHarness: 'codex', role: '下游', taskPrompt: 'x', dependsOnTaskIds: [] };
  store.createAgentTask({ id: 'other-turn', sessionId, parentTurnId: 'old', masterHarness: 'codex', workerHarness: 'codex',
    role: '旧任务', taskPrompt: 'x', mode: 'read_only', modelId: '' });
  assert.throws(() => engine.dispatchTask(context, { ...input, dependsOnTaskIds: ['other-turn'] }), error => error.code === 40301 && /不属于本轮/u.test(error.message));
  const running = engine.dispatchTask(context, { workerHarness: 'codex', role: '上游', taskPrompt: 'x' });
  await tick();
  assert.throws(() => engine.dispatchTask(context, { ...input, dependsOnTaskIds: [running.id] }), error => error.code === 40901 && /尚未结束/u.test(error.message));
  await engine.cancelSessionTask(sessionId, running.id);
  assert.throws(() => engine.dispatchTask(context, { ...input, dependsOnTaskIds: [running.id] }), error => error.code === 40901 && /已中止/u.test(error.message));
  const seed = (id, mode, patch) => store.updateAgentTask(store.createAgentTask({ id, sessionId, parentTurnId: 'turn', masterHarness: 'codex',
    workerHarness: 'codex', role: id, taskPrompt: 'x', mode, modelId: '' }).id, patch);
  const done = { summary: 'ok', errorMessage: null, files: [] };
  seed('failed', 'read_only', { status: 'failed', errorMessage: 'x', ...done });
  assert.throws(() => engine.dispatchTask(context, { ...input, dependsOnTaskIds: ['failed'] }), /已失败/u);
  seed('readonly', 'read_only', { status: 'completed', ...done });
  assert.doesNotThrow(() => engine.dispatchTask(context, { ...input, dependsOnTaskIds: ['readonly'] }));
  const worktree = { worktreePath: '/x', worktreeBranch: 'creaone/wt/x', baseTree: 'a' };
  seed('unmerged', 'workspace_write', { status: 'completed', ...done, ...worktree });
  assert.throws(() => engine.dispatchTask(context, { ...input, dependsOnTaskIds: ['unmerged'] }),
    error => error.code === 40901 && /独立 Worktree.*尚未采纳合入/u.test(error.message));
  seed('merged', 'workspace_write', { status: 'merged', ...done, ...worktree });
  assert.doesNotThrow(() => engine.dispatchTask(context, { ...input, dependsOnTaskIds: ['merged'] }));
  gate.resolve();
  await engine.waitTasks(context, { timeoutMs: 10_000 });
});

test('拒绝防绕过：用户拒绝的 Worker 记录拒绝终态，同角色不得改派，等价操作在同轮直接拒绝不再弹审批', async t => {
  const home = tempHome(t, 'creaone-denial-');
  const store = new Store(join(home, 'data'));
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  const workspaceRoot = join(home, 'ws');
  const outside = join(home, 'outside.txt');
  mkdirSync(workspaceRoot);
  writeFileSync(outside, 'secret');
  const workspace = store.createWorkspace({ name: 'ws', kind: 'coding', rootPath: workspaceRoot });
  const sessionId = store.createSession({ workspaceId: workspace.id, permissionMode: 'standard' }).id;
  const approvals = [];
  const gate = new PermissionGate((type, data) => { if (type === 'approval_required') approvals.push(data); });
  const prompts = [];
  const engine = new OrchestratorEngine({
    store, home: join(home, 'rt'), gate, publish: () => {}, isMasterActive: () => true, workerApprovalTimeoutMs: 0,
    registry: { get: () => ({ async run(request, callbacks) {
      const ask = async (callId, path) => {
        const decision = callbacks.approve({ callId, toolName: 'Read', commandOrPath: path, riskLevel: 'L1' });
        const queued = gate.hasPendingTask(request.worker.taskId);
        return { role: request.worker.role, approved: await decision, queued };
      };
      prompts.push(await ask('read', outside));
      if (request.worker.role === '审测') prompts[0].sameWorkerRetry = await ask('retry', outside);
    } }) },
  });
  t.after(async () => { await engine.close(); store.close(); });
  const context = { sessionId, turnId: 'turn', masterHarness: 'codex', depth: 0,
    autonomousSnapshot: snapshot(), collaborationMode: 'auto' };
  const denied = engine.dispatchTask(context, { workerHarness: 'codex', role: '审测', taskPrompt: '读外部文件', mode: 'read_only' });
  await until(() => approvals.length === 1);
  assert.equal(gate.hasPendingTask(denied.id), true);
  gate.resolve(approvals[0].approvalId, 'reject');
  const [record] = await engine.waitTasks(context, { taskIds: [denied.id], timeoutMs: 10_000 });
  assert.equal(record.status, 'completed');
  assert.equal(record.denialReason, 'user_denied');
  assert.equal(record.approvalCount, 1);
  assert.deepEqual(prompts[0], { role: '审测', approved: false, queued: true,
    sameWorkerRetry: { role: '审测', approved: false, queued: false } });
  assert.equal(approvals.length, 1, '同一 Worker 的等价重试不再弹第二次审批');
  assert.throws(() => engine.dispatchTask(context, { workerHarness: 'codex', role: '审测', taskPrompt: '换个说法再读', mode: 'read_only' }),
    error => error.code === 40301 && /用户已拒绝「审测」.*不得改派/u.test(error.message));
  // 另一个角色的 Worker 申请等价操作：按指纹直接拒绝，审批卡不再出现。
  engine.dispatchTask(context, { workerHarness: 'codex', role: '调研', taskPrompt: '再读一次', mode: 'read_only' });
  await until(() => prompts.length === 2);
  assert.deepEqual(prompts[1], { role: '调研', approved: false, queued: false });
  assert.equal(approvals.length, 1);
});

test('并发限流作用域隔离：自主协同 Worker 受冻结上限约束，固定编排派单只受会话级上限约束', async t => {
  const home = tempHome(t, 'creaone-limits-');
  const store = new Store(join(home, 'data'));
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const release = Promise.withResolvers();
  let running = 0;
  let peak = 0;
  const engine = new OrchestratorEngine({
    store, home: join(home, 'rt'), publish: () => {}, isMasterActive: () => true,
    registry: { get: () => ({ async run() { running++; peak = Math.max(peak, running); await release.promise; running--; } }) },
  });
  t.after(async () => { release.resolve(); await engine.close(); store.close(); });
  const autonomous = { sessionId, turnId: 'auto', masterHarness: 'codex', depth: 0,
    autonomousSnapshot: snapshot({ maxConcurrency: 2 }), collaborationMode: 'auto' };
  const input = { workerHarness: 'codex', role: '调研', taskPrompt: 'x' };
  const tasks = Array.from({ length: 5 }, () => engine.dispatchTask(autonomous, input));
  await until(() => running === 2);
  assert.deepEqual(tasks.map(task => engine.getTaskOutput(autonomous, task.id).status), ['running', 'running', 'queued', 'queued', 'queued']);
  // 固定编排（无冻结快照）的派单不受普通聊天上限影响，只受会话级上限 4 约束。
  const pipeline = { sessionId, turnId: 'pipeline', masterHarness: 'codex', depth: 0 };
  const pipelineTasks = Array.from({ length: 3 }, () => engine.dispatchTask(pipeline, input));
  await tick();
  assert.equal(running, 4);
  assert.equal(engine.getTaskOutput(pipeline, pipelineTasks[2].id).status, 'queued');
  assert.equal(engine.unfinishedTaskCount(sessionId), 8);
  assert.equal(engine.unfinishedTaskCount(sessionId, 'auto'), 5);
  release.resolve();
  await Promise.all([engine.waitTasks(autonomous, { timeoutMs: 10_000 }), engine.waitTasks(pipeline, { timeoutMs: 10_000 })]);
  assert.ok(peak <= SESSION_WORKER_LIMIT);
  assert.equal(engine.unfinishedTaskCount(sessionId), 0);
  // 固定编排轮次没有共享名额，内置子代理不需要等待。
  assert.equal(engine.acquireAutonomousSlot(pipeline, new AbortController().signal), undefined);
  assert.equal(engine.acquireAutonomousSlot({ ...autonomous, collaborationMode: 'single' }, new AbortController().signal), undefined);
});

test('内置子代理与自主协同 Worker 共用并发名额：上限 1 时子代理等待 Worker 结束', { timeout: 20_000 }, async t => {
  const home = tempHome(t, 'creaone-shared-slots-');
  const store = new Store(join(home, 'data'));
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const release = Promise.withResolvers();
  const engine = new OrchestratorEngine({
    store, home: join(home, 'rt'), publish: () => {}, isMasterActive: () => true,
    registry: { get: () => ({ async run() { await release.promise; } }) },
  });
  t.after(async () => { release.resolve(); await engine.close(); store.close(); });
  const context = { sessionId, turnId: 'turn', masterHarness: 'codex', depth: 0,
    autonomousSnapshot: snapshot({ maxConcurrency: 1 }), collaborationMode: 'auto' };
  const task = engine.dispatchTask(context, { workerHarness: 'codex', role: '调研', taskPrompt: 'x' });
  await until(() => engine.getTaskOutput(context, task.id).status === 'running');
  let acquired = false;
  const slot = engine.acquireAutonomousSlot(context, new AbortController().signal).then(release => { acquired = true; return release; });
  let secondAcquired = false;
  const second = engine.acquireAutonomousSlot(context, new AbortController().signal).then(release => { secondAcquired = true; return release; });
  await tick();
  assert.equal(acquired, false, 'Worker 占用唯一名额时子代理必须等待');
  assert.equal(secondAcquired, false);
  release.resolve();
  await engine.waitTasks(context, { taskIds: [task.id], timeoutMs: 10_000 });
  const releaseSlot = await slot;
  assert.equal(acquired, true);
  await tick();
  assert.equal(secondAcquired, false, '名额按先来后到移交，第二个等待者继续排队');
  releaseSlot();
  const releaseSecond = await second;
  assert.equal(secondAcquired, true);
  releaseSecond();
});

test('Worker 完成时按真实 Diff 核查范围：越界文件写入记录并阻断采纳与试改送审', { timeout: 30_000 }, async t => {
  const home = tempHome(t, 'creaone-out-of-scope-');
  const repo = gitRepo(home);
  const store = new Store(join(home, 'data'));
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  const workspace = store.createWorkspace({ name: 'repo', kind: 'coding', rootPath: repo });
  const sessionId = store.createSession({ workspaceId: workspace.id }).id;
  const events = [];
  const progress = [];
  const engine = new OrchestratorEngine({
    store, home: join(home, 'rt'), publish: (type, data) => {
      if (type === 'task_out_of_scope') events.push(data);
      if (type === 'task_progress' && data.usage) progress.push(data.usage);
    },
    isMasterActive: () => true, withRepoLock: (_id, _repo, work) => work(),
    registry: { get: () => ({ async run(request, callbacks) {
      callbacks.usage({ inputTokens: 120, outputTokens: 30, cachedInputTokens: 100 });
      callbacks.emit('tool_call', { callId: 'write', toolName: 'write_file', args: { path: 'src/api/user.ts' } });
      mkdirSync(join(request.cwd, 'src', 'api'), { recursive: true });
      mkdirSync(join(request.cwd, 'lib'), { recursive: true });
      writeFileSync(join(request.cwd, 'src', 'api', 'user.ts'), 'export const a = 1;\n');
      writeFileSync(join(request.cwd, 'lib', 'sneaky.ts'), 'export const b = 2;\n');
      callbacks.emit('text_delta', { delta: '已完成接口' });
    } }) },
  });
  t.after(async () => { await engine.close(); store.close(); });
  const context = { sessionId, turnId: 'turn', masterHarness: 'codex', depth: 0,
    autonomousSnapshot: snapshot(), collaborationMode: 'auto' };
  const dispatched = engine.dispatchTask(context, { workerHarness: 'codex', role: '后端接口', taskPrompt: '写接口', mode: 'workspace_write', fileScope: ['src/api'] });
  const [task] = await engine.waitTasks(context, { taskIds: [dispatched.id], timeoutMs: 20_000 });
  assert.equal(task.status, 'completed', task.errorMessage);
  assert.ok(task.worktreePath, '写入任务默认在独立 Worktree 中完成');
  assert.deepEqual(task.fileScope, ['src/api']);
  assert.deepEqual(task.outOfScopeFiles, ['lib/sneaky.ts']);
  assert.deepEqual(task.usage, { inputTokens: 120, outputTokens: 30, cachedInputTokens: 100 });
  assert.equal(task.approvalCount, 0);
  assert.deepEqual(events.map(event => event.files), [['lib/sneaky.ts']]);
  assert.ok(progress.length >= 1, '进度事件附带最新用量');
  await assert.rejects(engine.mergeTask(sessionId, task.id), error => error.code === 40301 && /超出声明文件范围.*lib\/sneaky.ts/u.test(error.message));
  assert.equal(store.agentTask(task.id).status, 'completed', '阻断采纳后任务保持已完成待处理');
  const preview = await engine.draftPreview(sessionId, task.id);
  assert.equal(preview.canSubmit, false);
  assert.ok(preview.blockers.some(blocker => /超出声明文件范围.*lib\/sneaky.ts/u.test(blocker)));
  await assert.rejects(engine.draftSubmit(sessionId, task.id, { confirmed: true, previewDigest: preview.previewDigest }), /超出声明文件范围/u);
  assert.equal((await engine.discardTask(sessionId, task.id)).discarded, true);
});

test('完成检查通过后手工试改新增越界文件：送审预览按候选树重新核对，采纳按冻结候选树重新核对', { timeout: 30_000 }, async t => {
  const home = tempHome(t, 'creaone-trial-scope-');
  const repo = gitRepo(home);
  const store = new Store(join(home, 'data'));
  store.saveHarnessConfig('codex', { executablePath: process.execPath });
  const workspace = store.createWorkspace({ name: 'repo', kind: 'coding', rootPath: repo });
  const sessionId = store.createSession({ workspaceId: workspace.id }).id;
  const engine = new OrchestratorEngine({
    store, home: join(home, 'rt'), publish: () => {}, isMasterActive: () => true,
    withRepoLock: (_id, _repo, work) => work(),
    registry: { get: () => ({ async run(request) {
      mkdirSync(join(request.cwd, 'src'), { recursive: true });
      writeFileSync(join(request.cwd, 'src', 'ok.ts'), 'export const ok = 1;\n');
    } }) },
  });
  t.after(async () => { await engine.close(); store.close(); });
  const context = { sessionId, turnId: 'turn', masterHarness: 'codex', depth: 0,
    autonomousSnapshot: snapshot(), collaborationMode: 'auto' };
  const dispatched = engine.dispatchTask(context, { workerHarness: 'codex', role: '模块', taskPrompt: '写模块', mode: 'workspace_write', fileScope: ['src'] });
  const [task] = await engine.waitTasks(context, { taskIds: [dispatched.id], timeoutMs: 20_000 });
  assert.equal(task.status, 'completed', task.errorMessage);
  assert.deepEqual(task.outOfScopeFiles ?? [], []);
  // 用户在工作树里手工新增一个范围外的文件（模拟试改绕过完成检查）。
  writeFileSync(join(task.worktreePath, 'config.yml'), 'trial: true\n');
  const preview = await engine.draftPreview(sessionId, task.id);
  assert.equal(preview.canSubmit, false);
  assert.ok(preview.blockers.some(blocker => /超出声明文件范围.*config.yml/u.test(blocker)), JSON.stringify(preview.blockers));
  await assert.rejects(engine.draftSubmit(sessionId, task.id, { confirmed: true, previewDigest: preview.previewDigest }), /config\.yml/u);
  assert.deepEqual(store.agentTask(task.id).outOfScopeFiles, ['config.yml']);
  // 模拟升级前留下的记录（没有越界标记），而完成时登记的候选树本身含越界文件：
  // 合并入口必须按冻结的候选树再核对，不能只信记录里的标记。
  store.run('UPDATE agent_tasks SET out_of_scope_files_json=NULL WHERE id=?', task.id);
  assert.deepEqual(store.agentTask(task.id).outOfScopeFiles, undefined);
  execFileSync('git', ['-C', task.worktreePath, 'add', '-A']);
  const tree = execFileSync('git', ['-C', task.worktreePath, 'write-tree']).toString().trim();
  execFileSync('git', ['-C', task.worktreePath, 'update-ref', `refs/creaone/worktrees/${sessionId}/${task.id}/ready`, tree]);
  await assert.rejects(engine.mergeTask(sessionId, task.id), error => error.code === 40301 && /config\.yml/u.test(error.message));
  assert.deepEqual(store.agentTask(task.id).outOfScopeFiles, ['config.yml'], '复核结果写回记录供界面展示');
  assert.equal(store.agentTask(task.id).status, 'completed');
});
