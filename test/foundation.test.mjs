import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { fileConflictConfirmation } from '../src/storage/file-conflict-preview.ts';

function fixture(t, beforeCleanup = () => {}) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-test-')));
  t.after(() => {
    beforeCleanup();
    rmSync(home, { recursive: true, force: true });
  });
  return home;
}

test('拒绝路径穿越和指向空间外的链接', async t => {
  const { workspacePath } = await import('../src/platform/paths.ts');
  const home = fixture(t);
  const root = join(home, 'root');
  mkdirSync(root);
  mkdirSync(join(home, 'outside'));
  symlinkSync(join(home, 'outside'), join(root, 'link'), 'junction');
  assert.throws(() => workspacePath(root, '../outside'), { code: 40301 });
  assert.throws(() => workspacePath(root, 'link/new.txt', true), { code: 40301 });
  assert.equal(workspacePath(root, 'new.txt', true), join(root, 'new.txt'));
});

test('初始化 WAL、种子数据并同步索引标题和事件', async t => {
  const { Store } = await import('../src/storage/db.ts');
  let store;
  store = new Store(fixture(t, () => store?.close()));
  assert.equal(store.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(store.extensions().plugins.length, 4);
  const workspace = store.workspaces()[0];
  const session = store.createSession({ workspaceId: workspace.id, title: '计划讨论' });
  store.append(session.id, 'user', 'user_message', { content: '修复登录异常' });
  assert.equal(store.sessions(undefined, '登录')[0].id, session.id);
  assert.equal(store.sessions(undefined, '计划')[0].id, session.id);
  store.updateSession(session.id, { title: '新标题' });
  assert.equal(store.sessions(undefined, '计划').length, 0);
  store.deleteSession(session.id);
  assert.equal(store.sessions(undefined, '登录').length, 0);
});

test('会话置顶与取消置顶持久化状态和时间戳，且不修改 updatedAt', async t => {
  const { Store } = await import('../src/storage/db.ts');
  let store;
  store = new Store(fixture(t, () => store?.close()));
  const workspace = store.workspaces()[0];
  const session = store.createSession({ workspaceId: workspace.id, title: '常看会话' });
  const originalUpdatedAt = session.updatedAt;
  assert.equal(session.pinned, undefined);

  await new Promise(resolve => setTimeout(resolve, 10));
  const pinned = store.updateSession(session.id, { pinned: true });
  assert.equal(pinned.pinned, true);
  assert.ok(pinned.pinnedAt && Number.isFinite(Date.parse(pinned.pinnedAt)));
  assert.equal(pinned.updatedAt, originalUpdatedAt);
  assert.equal(store.sessions()[0].pinned, true);
  assert.equal(store.sessions()[0].pinnedAt, pinned.pinnedAt);

  await new Promise(resolve => setTimeout(resolve, 10));
  const unpinned = store.updateSession(session.id, { pinned: false });
  assert.equal(unpinned.pinned, undefined);
  assert.equal(unpinned.pinnedAt, undefined);
  assert.equal(unpinned.updatedAt, originalUpdatedAt);
  assert.equal(store.session(session.id).pinned, undefined);
});

test('外部 Agent 常驻设置按会话持久化，取消后仅清除显式常驻偏好', async t => {
  const { Store } = await import('../src/storage/db.ts');
  let store;
  store = new Store(fixture(t, () => store?.close()));
  const session = store.createSession({ workspaceId: store.workspaces()[0].id, title: '长任务会话' });
  assert.equal(session.agentKeepAlive, undefined);
  assert.equal(store.updateSession(session.id, { agentKeepAlive: true }).agentKeepAlive, true);
  assert.equal(store.session(session.id).agentKeepAlive, true);
  assert.equal(store.updateSession(session.id, { agentKeepAlive: false }).agentKeepAlive, undefined);
  assert.equal(store.session(session.id).agentKeepAlive, undefined);
});

test('会话最近轮次取自最新一条带 turnId 的事件', async t => {
  const { Store } = await import('../src/storage/db.ts');
  let store;
  store = new Store(fixture(t, () => store?.close()));
  const session = store.createSession({ workspaceId: store.workspaces()[0].id });
  assert.equal(store.latestEventTurnId(session.id), undefined);
  store.append(session.id, 'user', 'user_message', { turnId: 'turn-1', content: '第一轮' });
  store.append(session.id, 'tool', 'snapshot_created', { turnId: 'turn-2', snapshot: {} });
  store.append(session.id, 'system', 'session_title_updated', { title: '不含轮次的事件' });
  assert.equal(store.latestEventTurnId(session.id), 'turn-2');
});

test('旧技能与 MCP 表迁移后保留已有记录并支持重复初始化', async t => {
  const { Store } = await import('../src/storage/db.ts');
  const { createKeychain } = await import('../electron/keychain.ts');
  const home = fixture(t);
  const old = new DatabaseSync(join(home, 'creaone.sqlite'));
  old.exec(`
    CREATE TABLE skills (id TEXT PRIMARY KEY, plugin_id TEXT, source TEXT, scene TEXT, name TEXT, content_md TEXT, enabled INTEGER);
    CREATE TABLE mcp_servers (id TEXT PRIMARY KEY, plugin_id TEXT, name TEXT, transport TEXT, config_json TEXT, auth_ref TEXT, enabled INTEGER);
    INSERT INTO skills VALUES ('old-skill', NULL, 'local', 'coding', '既有技能', '既有内容', 0);
    INSERT INTO mcp_servers VALUES ('old-server', NULL, '既有服务', 'stdio', '{}', NULL, 0);
  `);
  const headers = { Authorization: 'Bearer old-mcp-credential' };
  old.prepare('INSERT INTO mcp_servers VALUES (?,NULL,?,?,?,NULL,0)').run('old-http', '既有 HTTP 服务', 'sse',
    JSON.stringify({ url: 'http://127.0.0.1/sse', headers, riskLevel: 'L2' }));
  old.close();
  const host = createKeychain();
  for (let i = 0; i < 2; i++) {
    const store = new Store(home);
    try {
      store.initializeMcp(host);
      const skill = store.extensions().skills.find(item => item.id === 'old-skill');
      assert.deepEqual([skill.description, skill.installPath, skill.enabled, skill.contentMd], ['', null, false, '既有内容']);
      assert.deepEqual([skill.always, skill.match], [false, undefined]);
      const server = store.mcpServer('old-server');
      assert.deepEqual([server.riskLevel, server.status, server.lastError, server.enabled], ['L3', 'idle', null, false]);
      assert.ok(Number.isFinite(Date.parse(server.updatedAt)));
      const http = store.mcpServer('old-http');
      assert.equal(http.riskLevel, 'L2');
      assert.deepEqual(store.mcpConnection(http, host), { url: 'http://127.0.0.1/sse', headers });
      assert.ok(!store.db.prepare("SELECT config_json FROM mcp_servers WHERE id='old-http'").get().config_json.includes(headers.Authorization));
      assert.ok(store.db.prepare('PRAGMA table_info(skills)').all().some(column => column.name === 'scanned_at'));
    } finally { store.close(); }
  }
});

test('旧会话迁移后保留历史摘要，忽略旧执行限制并还原压缩游标和统计', async t => {
  const { Store } = await import('../src/storage/db.ts');
  const home = fixture(t);
  const old = new DatabaseSync(join(home, 'creaone.sqlite'));
  old.exec(`
    CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, root_path TEXT, last_opened_at TEXT NOT NULL);
    INSERT INTO workspaces VALUES ('personal', '个人助手空间', 'personal', NULL, '2026-01-01');
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      scene TEXT NOT NULL, title TEXT NOT NULL, title_auto INTEGER NOT NULL, summary_text TEXT, updated_at TEXT NOT NULL
    );
    INSERT INTO sessions VALUES ('old-session', 'personal', 'office', '既有会话', 0, '旧摘要', '2026-01-01');
    CREATE TABLE app_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
    INSERT INTO app_settings VALUES ('agent_config', '{"maxModelSteps":25}');
  `);
  old.close();
  const initial = new Store(home);
  try {
    const session = initial.session('old-session');
    assert.equal(session.permissionMode, 'standard');
    assert.equal(session.agentKeepAlive, undefined);
    assert.deepEqual(initial.agentConfig(), { defaultPermissionMode: 'standard', defaultHarnessId: '', backgroundSummaryEnabled: false, fastshAccelerationEnabled: true, taskStateRecoveryEnabled: false });
    assert.equal(session.summaryText, '旧摘要');
    assert.equal(session.compactedBeforeSeq, 0);
    assert.deepEqual(session.stats, {
      rounds: 0, steps: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0,
      lastContextTokens: 0, contextWindow: 128000, tokensPerSec: 0, cacheHitRate: 0,
    });
    const stats = { ...session.stats, rounds: 1, steps: 1, inputTokens: 100, outputTokens: 10, totalTokens: 110 };
    initial.updateSessionStats(session.id, stats);
    assert.deepEqual(initial.session(session.id).stats, stats);
    initial.saveSessionCompaction(session.id, '新摘要', 3, { ...stats, lastContextTokens: 2 });
  } finally { initial.close(); }
  const reopened = new Store(home);
  try {
    const [session] = reopened.sessions('personal');
    assert.deepEqual([session.summaryText, session.compactedBeforeSeq, session.stats.rounds, session.stats.lastContextTokens],
      ['新摘要', 3, 1, 2]);
  } finally { reopened.close(); }
});

test('默认技能目录区分用户与项目来源，并跳过指向项目外的链接', t => {
  const home = fixture(t);
  const workspace = join(home, 'workspace');
  const global = join(home, '.gemini', 'antigravity', 'builtin', 'skills', 'global');
  const project = join(workspace, '.agents', 'skills', 'project');
  mkdirSync(global, { recursive: true });
  mkdirSync(project, { recursive: true });
  writeFileSync(join(global, 'SKILL.md'), '---\nname: 本机排查\n---\n本机技能');
  writeFileSync(join(project, 'SKILL.md'), '---\nname: 项目约定\nscene: coding\n---\n项目技能');
  symlinkSync(join(home, '.gemini'), join(project, 'outside'), 'junction');
  const moduleUrl = new URL('../src/tools/skill-scanner.ts', import.meta.url).href;
  const script = `
    import { scanSkills } from ${JSON.stringify(moduleUrl)};
    console.log(JSON.stringify(await scanSkills([process.argv[1]], AbortSignal.timeout(5000))));
  `;
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.CREAONE_SKILL_DIRS;
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script, workspace], { env, encoding: 'utf8' });
  const skills = JSON.parse(stdout);
  assert.deepEqual(skills.map(({ source, name, scene }) => ({ source, name, scene })), [
    { source: 'discovered', name: '本机排查', scene: 'triage' },
    { source: 'project', name: '项目约定', scene: 'coding' },
  ]);
});

test('技能扫描的技能数量与遍历目录数都有上限，触顶后保留按名称排序的前一部分', async t => {
  const home = fixture(t);
  const root = join(home, 'skills');
  for (const name of ['a-1', 'a-2', 'a-3', 'a-4']) {
    mkdirSync(join(root, name), { recursive: true });
    writeFileSync(join(root, name, 'SKILL.md'), `---\nname: ${name}\n---\n${name}`);
  }
  const original = process.env.CREAONE_SKILL_DIRS;
  process.env.CREAONE_SKILL_DIRS = root;
  try {
    const { scanSkills } = await import('../src/tools/skill-scanner.ts');
    const names = async options => (await scanSkills([], new AbortController().signal, options)).map(skill => skill.name);
    assert.deepEqual(await names(), ['a-1', 'a-2', 'a-3', 'a-4']);
    assert.deepEqual(await names({ maxSkills: 3 }), ['a-1', 'a-2', 'a-3']);
    // 根目录与每个技能目录各计一次：上限 3 时只走到前两个技能。
    assert.deepEqual(await names({ maxDirectories: 3 }), ['a-1', 'a-2']);
  } finally {
    if (original === undefined) delete process.env.CREAONE_SKILL_DIRS;
    else process.env.CREAONE_SKILL_DIRS = original;
  }
});

test('整轮撤销先检测所有冲突，并逆序恢复重复修改和新文件', async t => {
  const { Store } = await import('../src/storage/db.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  let store;
  const home = fixture(t, () => store?.close());
  const root = join(home, 'root');
  mkdirSync(root);
  const storage = join(home, 'data');
  store = new Store(storage);
  const workspace = store.createWorkspace({ name: '测试', kind: 'coding', rootPath: root });
  const { id } = store.createSession({ workspaceId: workspace.id });
  const snapshots = new Snapshots(store, storage);
  const file = join(root, 'a.txt');
  const created = join(root, 'b.txt');
  writeFileSync(file, '原始\n');
  assert.match(snapshots.write(id, 'turn', root, file, '第一版\n').diffText, /\+第一版/);
  snapshots.write(id, 'turn', root, file, '第二版\n');
  snapshots.write(id, 'turn', root, created, '新建\n');
  writeFileSync(file, '外部修改\n');
  let confirmation;
  assert.throws(() => snapshots.revertTurn(id, 'turn', false), error => {
    assert.equal(error.code, 40901);
    confirmation = fileConflictConfirmation(error.data.files);
    return true;
  });
  assert.equal(readFileSync(created, 'utf8'), '新建\n');
  snapshots.revertTurn(id, 'turn', true, confirmation);
  assert.equal(readFileSync(file, 'utf8'), '原始\n');
  assert.equal(existsSync(created), false);
  assert.equal(snapshots.list(id).filter(item => item.reverted).length, 3);
});

test('分段读取与局部补丁保存快照，并可单独撤销', async t => {
  const { Store } = await import('../src/storage/db.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const { FileTools } = await import('../src/tools/fs-tools.ts');
  let store;
  const home = fixture(t, () => store?.close());
  const root = join(home, 'workspace');
  mkdirSync(root);
  const target = join(root, '记录.txt');
  writeFileSync(target, '第一行\n第二行\n第三行\n');
  const storage = join(home, 'data');
  store = new Store(storage);
  const { id: workspaceId } = store.createWorkspace({ name: '测试', kind: 'coding', rootPath: root });
  const { id } = store.createSession({ workspaceId });
  const snapshots = new Snapshots(store, storage);
  const emitted = [];
  const files = new FileTools(root, snapshots, id, 'patch-turn', snapshot => emitted.push(snapshot));
  assert.deepEqual(files.search({ query: '*.txt' }).paths, ['记录.txt']);
  assert.equal(files.read({ path: '记录.txt', startLine: 2, endLine: 2 }).content, '第二行');
  const change = files.patch({
    path: '记录.txt', patch: '--- a/记录.txt\n+++ b/记录.txt\n@@ -2 +2 @@\n-第二行\n+补丁行\n',
  });
  assert.equal(change.snapshotId, emitted[0].id);
  assert.equal(readFileSync(target, 'utf8'), '第一行\n补丁行\n第三行\n');
  snapshots.revert(change.snapshotId, false);
  assert.equal(readFileSync(target, 'utf8'), '第一行\n第二行\n第三行\n');
});

test('审批按会话和工作区放行 L2，L3 仍需审批并可拒绝、中止', async () => {
  const { PermissionGate } = await import('../src/runtime/permission-gate.ts');
  const events = [];
  const gate = new PermissionGate((type, data) => events.push({ type, data }));
  const args = { sessionId: 'session', turnId: 'turn', workspaceId: 'workspace',
    callId: 'call', toolName: 'write_file', riskLevel: 'L2', commandOrPath: 'a.txt' };
  const controller = new AbortController();
  const first = gate.wait(args, controller.signal);
  const approval = events.at(-1).data.approvalId;
  gate.resolve(approval, 'allow_session');
  assert.equal(await first, true);
  assert.equal(await gate.wait(args, controller.signal), true);
  const third = gate.wait({ ...args, riskLevel: 'L3' }, controller.signal);
  const highRisk = events.at(-1).data.approvalId;
  assert.throws(() => gate.resolve(highRisk, 'allow_session'), { code: 40001 });
  assert.equal(gate.hasPending('session'), true);
  gate.resolve(highRisk, 'reject');
  assert.equal(await third, false);
  const fourth = gate.wait({ ...args, workspaceId: 'other' }, controller.signal);
  controller.abort();
  await assert.rejects(fourth, { name: 'AbortError' });
  assert.equal(gate.hasPending('session'), false);
});

test('子进程保留中文 UTF-8 输出，支持超时停止和输出截断', { timeout: 8000 }, async t => {
  const { runProcess, runWindowsScript } = await import('../src/platform/process.ts');
  const cwd = fixture(t);
  const output = process.platform === 'win32'
    ? await runWindowsScript("[Console]::WriteLine('中文路径')", cwd, AbortSignal.timeout(5000), 5000)
    : await runProcess(process.execPath, ['-e', "console.log('中文路径')"], cwd, AbortSignal.timeout(5000), 5000);
  assert.match(output.stdout, /中文路径/);
  const timed = await runProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], cwd, new AbortController().signal, 200);
  assert.equal(timed.timedOut, true);
  assert.notEqual(timed.exitCode, 0);
  if (process.platform !== 'win32') assert.equal(timed.treeTerminated, true);
  const large = await runProcess(process.execPath, ['-e', "process.stdout.write('x'.repeat(80_000))"], cwd,
    AbortSignal.timeout(5000), 5000);
  assert.equal(large.truncated, true);
  assert.equal(large.stdout.length, 64 * 1024);
});

test('Windows 超时后父进程和孙进程均已退出', { skip: process.platform !== 'win32', timeout: 12_000 }, async t => {
  const { runProcess } = await import('../src/platform/process.ts');
  const cwd = fixture(t);
  const marker = join(cwd, 'pids.json');
  const parent = `
    const { spawn } = require('node:child_process');
    spawn(process.execPath, ['-e', ${JSON.stringify(`
      require('node:fs').writeFileSync(process.argv[1], JSON.stringify([process.ppid, process.pid]));
      setInterval(() => {}, 1000);
    `)}, process.argv[1]], { stdio: 'ignore', windowsHide: true });
    setInterval(() => {}, 1000);
  `;
  const result = await runProcess(process.execPath, ['-e', parent, marker], cwd, new AbortController().signal, 3000);
  assert.equal(result.timedOut, true);
  const pids = JSON.parse(readFileSync(marker, 'utf8'));
  try {
    assert.equal(result.treeTerminated, true);
    assert.equal(pids.length, 2);
    for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  } finally {
    for (const pid of pids) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出。 */ }
    }
  }
});

test('非 Electron 测试宿主支持密钥往返与前缀校验', async () => {
  const { createKeychain } = await import('../electron/keychain.ts');
  const keychain = createKeychain();
  const ciphertext = keychain.encrypt('example-secret');
  assert.ok(!ciphertext.includes('example-secret'));
  assert.equal(keychain.decrypt(ciphertext), 'example-secret');
  assert.throws(() => keychain.decrypt('example-secret'));
});

test('沙盒 preload 在精简的 CommonJS 环境只暴露约定的 IPC 方法', async () => {
  const source = readFileSync(new URL('../electron/preload.cts', import.meta.url), 'utf8');
  const config = JSON.parse(readFileSync(new URL('../tsconfig.json', import.meta.url), 'utf8'));
  const { options } = ts.convertCompilerOptionsFromJson(config.compilerOptions, process.cwd());
  const { outputText } = ts.transpileModule(source, { fileName: 'preload.cts', compilerOptions: options });
  let bridge;
  const handlers = new Map();
  const sent = [];
  const ipcRenderer = {
    invoke: (...args) => args,
    on: (event, listener) => handlers.set(event, listener),
    send: (...args) => sent.push(args),
  };
  runInNewContext(outputText, { require(name) {
    assert.equal(name, 'electron');
    return {
      contextBridge: { exposeInMainWorld(key, value) {
        assert.equal(key, 'creaoneHost');
        bridge = value;
      } },
      ipcRenderer,
    };
  } });
  assert.deepEqual(Object.keys(bridge).sort(), ['acknowledgeUpdateReady', 'cancelUpdateDownload', 'consumeUpdateRollback', 'copyText', 'deliverable', 'diagnoseProcesses', 'downloadUpdate', 'exportWorkbookFilters', 'getPlatformInfo', 'getRuntimeConfig', 'getUpdateCheckResult', 'getUpdateState', 'getWorkbenchWindowState', 'importWorkbookFilters', 'installUpdate', 'listSystemFonts', 'notificationStatus', 'notifyApproval', 'notifyStorage', 'notifyTest', 'onActivityChanged', 'onTaskOpen', 'onTraySleepPrepare', 'onUpdateCheckResult', 'onUpdateState', 'onWorkbenchWindowState', 'openDesktopPermissionSettings', 'openExternal', 'openUpdatePackage', 'pickDirectory', 'reportJank', 'reportRestoreDiag', 'revealStorageEntry', 'revokeExternalDeliverable', 'saveDiffAs', 'saveTaskHistory', 'saveVersionAs', 'selectExternalDeliverable', 'setApprovalNotifications', 'setGlobalShortcut', 'setTaskNotifications', 'setWindowTheme', 'windowControl']);
  assert.deepEqual(bridge.diagnoseProcesses(), ['creaone:diagnose-processes']);
  assert.deepEqual(bridge.saveVersionAs('s', 'a.txt', 'v', 'h'), ['creaone:save-version-as', 's', 'a.txt', 'v', 'h']);
  assert.deepEqual(bridge.saveDiffAs('s', 'a.xlsx', 'v', 'h', 'c'), ['creaone:save-diff-as', 's', 'a.xlsx', 'v', 'h', 'c']);
  assert.deepEqual(bridge.saveTaskHistory('name', 'csv'), ['creaone:save-task-history', 'name', 'csv']);
  assert.deepEqual(bridge.exportWorkbookFilters([], '销售.xlsx'), ['creaone:export-workbook-filters', [], '销售.xlsx']);
  assert.deepEqual(bridge.importWorkbookFilters(), ['creaone:import-workbook-filters']);
  assert.deepEqual(bridge.revealStorageEntry('exports', 's/report.docx'), ['creaone:reveal-storage-entry', 'exports', 's/report.docx']);
  assert.deepEqual(bridge.deliverable('s', 'a.txt', 'preview'), ['creaone:deliverable', 's', 'a.txt', 'preview']);
  assert.deepEqual(bridge.selectExternalDeliverable('s', 'w', 'E:\\a.mp4', 'a.mp4'), ['creaone:deliverable-select-external', 's', 'w', 'E:\\a.mp4', 'a.mp4']);
  assert.deepEqual(bridge.revokeExternalDeliverable('s', 'g1'), ['creaone:deliverable-revoke-external', 's', 'g1']);
  assert.deepEqual(bridge.getWorkbenchWindowState(), ['creaone:workbench-window-state']);
  bridge.reportRestoreDiag({ windowId: 1, seq: 2, restoreSeq: 1, phase: 'raf1', elapsedMs: 12.3 });
  assert.deepEqual(sent.at(-1), ['creaone:restore-diag', { windowId: 1, seq: 2, restoreSeq: 1, phase: 'raf1', elapsedMs: 12.3 }]);
  bridge.reportJank({ kind: 'long-task', durationMs: 783.2, thresholdMs: 200 });
  assert.deepEqual(sent.at(-1), ['creaone:jank', { kind: 'long-task', durationMs: 783.2, thresholdMs: 200 }]);
  assert.deepEqual(bridge.windowControl('minimize'), ['creaone:window', 'minimize']);
  assert.deepEqual(bridge.listSystemFonts({ refresh: true }), ['creaone:list-system-fonts', { refresh: true }]);
  assert.deepEqual(bridge.setWindowTheme('dark'), ['creaone:window-theme', 'dark']);
  assert.deepEqual(bridge.setApprovalNotifications(true), ['creaone:approval-notifications', true]);
  assert.deepEqual(bridge.setTaskNotifications({ completed: true, failed: false }),
    ['creaone:task-notifications', { completed: true, failed: false }]);
  assert.deepEqual(bridge.notifyTest(), ['creaone:notify-test']);
  assert.deepEqual(bridge.notificationStatus(), ['creaone:notification-status']);
  assert.deepEqual(bridge.copyText('筛选结果'), ['creaone:copy-text', '筛选结果']);
  assert.deepEqual(bridge.notifyApproval(), ['creaone:notify-approval', undefined]);
  assert.deepEqual(bridge.notifyApproval({ sessionId: 's1', approvalId: 'a1' }),
    ['creaone:notify-approval', { sessionId: 's1', approvalId: 'a1' }]);
  assert.deepEqual(bridge.notifyStorage(), ['creaone:notify-storage']);
  assert.deepEqual(bridge.openExternal('https://example.test/'), ['creaone:open-external', 'https://example.test/']);
  assert.deepEqual(bridge.openDesktopPermissionSettings('accessibility'), ['creaone:open-desktop-permission-settings', 'accessibility']);
  assert.deepEqual(bridge.setGlobalShortcut('Control+Shift+K'), ['creaone:shortcut', 'Control+Shift+K']);
  // 应用内更新：下载、取消与安装各自走独立通道。
  assert.deepEqual(bridge.downloadUpdate({ url: 'https://example.test/CreaOne.exe', fileName: 'CreaOne.exe' }),
    ['creaone:update-download', { url: 'https://example.test/CreaOne.exe', fileName: 'CreaOne.exe' }]);
  assert.deepEqual(bridge.cancelUpdateDownload(), ['creaone:update-cancel']);
  assert.deepEqual(bridge.cancelUpdateDownload('download-1'), ['creaone:update-cancel', 'download-1']);
  assert.deepEqual(bridge.installUpdate('C:/updates/CreaOne.exe'), ['creaone:update-install', 'C:/updates/CreaOne.exe']);
  assert.deepEqual(bridge.downloadUpdate({ url: 'https://example.test/CreaOne.exe', fileName: 'CreaOne.exe' }, undefined, '1.3.5'),
    ['creaone:update-download', { url: 'https://example.test/CreaOne.exe', fileName: 'CreaOne.exe' }, '1.3.5']);
  assert.deepEqual(bridge.installUpdate('C:/updates/CreaOne.exe', undefined, '1.3.5'),
    ['creaone:update-install', 'C:/updates/CreaOne.exe', '1.3.5']);
  assert.deepEqual(bridge.getUpdateCheckResult(), ['creaone:update-check-result']);
  assert.deepEqual(bridge.getUpdateState(), ['creaone:update-state']);
  assert.deepEqual(bridge.consumeUpdateRollback(), ['creaone:update-rollback']);
  assert.deepEqual(bridge.openUpdatePackage('C:/updates/CreaOne.exe'), ['creaone:update-open-package', 'C:/updates/CreaOne.exe']);
  assert.deepEqual(bridge.acknowledgeUpdateReady(), ['creaone:update-workbench-ready']);

  let activityEvents = 0;
  const stopActivity = bridge.onActivityChanged(() => { activityEvents += 1; });
  handlers.get('creaone:activity-changed')({});
  stopActivity();
  handlers.get('creaone:activity-changed')({});
  assert.equal(activityEvents, 1);

  const taskEvents = [];
  handlers.get('creaone:open-task')({}, { sessionId: 'buffered', workflowId: 'w1' });
  const stopTask = bridge.onTaskOpen(target => taskEvents.push(target));
  assert.deepEqual({ ...taskEvents[0] }, { sessionId: 'buffered', workflowId: 'w1' });
  handlers.get('creaone:open-task')({}, { sessionId: 'next', approvalId: 'a1' });
  assert.deepEqual({ ...taskEvents.at(-1) }, { sessionId: 'next', approvalId: 'a1' });
  handlers.get('creaone:open-task')({}, { sessionId: '' });
  handlers.get('creaone:open-task')({}, { sessionId: 'bad', workflowId: 4 });
  assert.equal(taskEvents.length, 2);
  stopTask();
  handlers.get('creaone:open-task')({}, { sessionId: 'after' });
  assert.equal(taskEvents.length, 2);

  let saved = 0;
  const stopSleep = bridge.onTraySleepPrepare(async () => { saved += 1; });
  handlers.get('creaone:prepare-tray-sleep')({}, 9);
  await new Promise(resolve => setImmediate(resolve));
  stopSleep();
  assert.equal(saved, 1);
  assert.deepEqual(sent.at(-1), ['creaone:tray-sleep-ready', 9, true]);
});

test('Shell 保留 UTF-8，复合命令和越界读取均判定为 L3', async t => {
  const { runShell, shellRisk } = await import('../src/tools/shell-tool.ts');
  const root = fixture(t);
  const protectedHome = join(root, '.runtime');
  const signal = new AbortController().signal;
  writeFileSync(join(root, '中文.txt'), '工作空间内容');
  assert.equal(shellRisk('pwd'), 'L1');
  assert.equal(shellRisk('cat 中文.txt', root, protectedHome), 'L1');
  assert.equal((await runShell({ command: 'cat 中文.txt' }, root, protectedHome, undefined, signal)).stdout.trim(), '工作空间内容');
  assert.equal(shellRisk('pwd && pwd', root, protectedHome), 'L3');
  assert.equal(shellRisk('cat ../outside', root, protectedHome), 'L3');
  const compound = process.platform === 'win32' ? 'Write-Output 甲; Write-Output 乙' : 'echo 甲; echo 乙';
  assert.deepEqual((await runShell({ command: compound }, root, protectedHome, undefined, signal)).stdout.trim().split(/\r?\n/u), ['甲', '乙']);
  await assert.rejects(runShell({ command: `cat "${join(protectedHome, 'private.txt')}"` }, root, protectedHome, undefined, signal), { code: 40301 });
});

test('同名清单按会话与事件隔离，人工修改重启后保留且不改原始产物', async t => {
  const { Store } = await import('../src/storage/db.ts');
  const home = fixture(t, () => store?.close());
  let store = new Store(home);
  const { id } = store.createSession({ workspaceId: 'personal' });
  const other = store.createSession({ workspaceId: 'personal' });
  const payload = { kind: 'review', title: '登录评审', summary: '', items: [{ id: 'a', level: '边界', text: '超时', done: false }] };
  const create = () => store.append(id, 'tool', 'artifact_preview', { kind: 'review', payload });
  const checklistId = create();
  create();
  const set = { op: 'set', checklistId, itemId: 'a', done: true };
  assert.throws(() => store.editReview(other.id, set), { code: 40401 });
  assert.throws(() => store.editReview(id, { ...set, itemId: 'missing' }), { code: 40401 });
  store.editReview(id, set);
  store.editReview(id, set);
  const add = { op: 'add', checklistId, level: '测试', text: '重试' };
  const saved = store.editReview(id, add);
  const updated = store.editReview(id, { ...set, itemId: saved.items[1].id });
  const manual = store.editReview(other.id, { ...add, checklistId: null });
  store.close();
  store = new Store(home);
  const [first, second] = store.workbenchEvents(id);
  assert.deepEqual(first.payload.payload, updated);
  assert.deepEqual(updated.items.map(item => [item.text, item.done]), [['超时', true], ['重试', true]]);
  assert.deepEqual(second.payload.payload, payload);
  assert.deepEqual(store.events(id)[0].payload.payload, payload);
  assert.equal(store.workbenchEvents(other.id)[0].id, manual.checklistId);
  store.deleteSession(id);
  assert.equal(store.get('SELECT count(*) AS count FROM review_changes').count, 0);
});

test('全局任务状态只显示每个会话的最新轮次，优先待审批，启动恢复不会重复写入', async t => {
  const { Store } = await import('../src/storage/db.ts');
  const store = new Store(fixture(t, () => store.close()));
  const create = () => store.createSession({ workspaceId: 'personal' }).id;
  const sessionId = create();
  const other = create();
  create();
  const turn = { sessionId, turnId: 'one' };
  const state = () => Object.fromEntries(store.sessionActivity().map(item => [item.sessionId, item.status]));
  store.append(sessionId, 'system', 'turn_started', turn);
  store.append(other, 'system', 'turn_completed', { turnId: 'two', finishReason: 'stop' });
  assert.deepEqual(state(), { [sessionId]: 'running', [other]: 'completed' });
  const usage = { elapsedMs: 200, calls: 2, inputTokens: 100, outputTokens: 50, tokenLimit: 1000,
    timeLimitMs: 0, partialCalls: 0 };
  store.run('INSERT INTO task_usage(session_id,turn_id,usage_json) VALUES (?,?,?)', sessionId, turn.turnId,
    JSON.stringify({ ...usage, sources: { private: true } }));
  assert.equal(store.sessionActivity().find(row => row.sessionId === sessionId).usage, undefined);
  const entry = store.sessionActivity([{ ...turn, approvalId: 'pending', detail: 'private' }],
    (sid, tid) => sid === sessionId && tid === turn.turnId ? 4300 : undefined).find(row => row.sessionId === sessionId);
  assert.deepEqual(entry.usage, { ...usage, elapsedMs: 4300 });
  assert.equal(entry.status, 'pending');
  assert.deepEqual(entry.approvalIds, ['pending']);
  assert.equal(JSON.stringify(entry).includes('private'), false);
  store.recoverInterruptedTurns();
  store.recoverInterruptedTurns();
  assert.equal(store.events(sessionId).length, 2);
  assert.deepEqual(state(), { [sessionId]: 'interrupted', [other]: 'completed' });
  assert.equal(store.sessionActivity().find(row => row.sessionId === sessionId).issue, 'interrupted');
  store.append(other, 'system', 'turn_error', { turnId: 'three', message: '连接超时 private' });
  const error = store.sessionActivity().find(row => row.sessionId === other);
  assert.equal(error.issue, 'timeout');
  assert.equal(JSON.stringify(error).includes('private'), false);
  store.append(other, 'system', 'turn_completed', { turnId: 'four', stepLimitReached: true });
  assert.equal(store.sessionActivity().find(row => row.sessionId === other).issue, 'steps');
  store.append(sessionId, 'system', 'turn_error', { turnId: 'three', message: 'error' });
  store.append(other, 'system', 'turn_completed', { turnId: 'four', finishReason: 'aborted' });
  assert.deepEqual(state(), { [sessionId]: 'failed', [other]: 'cancelled' });
});

test('任务中心识别待确认规划以及各阶段中断，保留恢复所需的产物和检查点', async t => {
  const { Store } = await import('../src/storage/db.ts');
  const store = new Store(fixture(t, () => store.close()));
  const phases = ['planning', 'awaiting_approval', 'implementing', 'reviewing'];
  for (const phase of phases) {
    const { id } = store.createSession({ workspaceId: 'personal' });
    const run = store.createWorkflowRun({ sessionId: id, workspaceId: 'personal', turnId: phase, prompt: phase,
      mode: 'full', status: phase, currentPhase: phase, maxRounds: 2, profileSnapshot: {} });
    store.updateWorkflowRun(run.id, { specMd: '需求', tasksMd: '任务', checkpointIds: ['cp'],
      stages: [{ phase, status: 'running', id: 'stage' }] });
    const item = store.sessionActivity().find(r => r.workflowId === run.id);
    assert.equal(item.workflowStatus, phase);
    assert.equal(item.status, phase === 'awaiting_approval' ? 'pending' : 'running');
  }
  store.recoverInterruptedWorkflowRuns();
  assert.equal(store.sessionActivity().length, phases.length);
  for (const item of store.sessionActivity()) {
    assert.equal(item.status, 'interrupted');
    const run = store.workflowRun(item.workflowId);
    assert.equal(run.currentPhase, run.turnId);
    assert.equal(run.stages[0].status, 'cancelled');
    assert.equal(run.specMd, '需求');
    assert.deepEqual(run.checkpointIds, ['cp']);
  }
});

test('轨迹增量只修改目标阶段并推进一次运行版本', async t => {
  const { Store } = await import('../src/storage/db.ts');
  const store = new Store(fixture(t, () => store.close()));
  const session = store.createSession({ workspaceId: 'personal' });
  const run = store.createWorkflowRun({ sessionId: session.id, workspaceId: 'personal', turnId: 'trace', prompt: '轨迹',
    mode: 'full', status: 'implementing', currentPhase: 'implementing', maxRounds: 1, profileSnapshot: {} });
  assert.equal(run.revision, 1);
  const stages = [
    { id: 'plain', phase: 'planning', role: 'planner', round: 0, harnessId: 'codex', modelId: '', status: 'completed', summary: '保留' },
    { id: 'live', phase: 'implementing', role: 'backend', round: 0, harnessId: 'codex', modelId: '', status: 'running', summary: '开始' },
  ];
  const saved = store.updateWorkflowRun(run.id, { stages });
  assert.equal(saved.revision, 2);
  const revision = store.updateWorkflowStages(run.id, [{ ...stages[1], status: 'completed', summary: '完成' }]);
  assert.equal(revision, 3);
  const next = store.workflowRun(run.id);
  assert.equal(next.revision, 3);
  assert.deepEqual(next.stages[0], stages[0]);
  assert.equal(next.stages[1].summary, '完成');
});
