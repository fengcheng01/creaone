import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { resolveCliExecutable } from '../src/platform/process.ts';
import { Store } from '../src/storage/db.ts';
import { PersonalAssistantService } from '../src/runtime/personal-assistant-service.ts';
import { AssistantToolController } from '../src/runtime/assistant-tools.ts';
import { buildAssistantIdentityContext, buildAssistantMemoryContext } from '../src/runtime/memory-context.ts';
import { normalizeComparableWorktreePath } from '../src/storage/git-worktrees.ts';
import { ProjectControlRepository } from '../src/storage/project-control-repository.ts';
import { writeNodeCli } from './fixtures/node-cli.mjs';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'creaone-pa-v2-'));
}

/** 清理临时目录，对 Windows 上句柄刚关闭后的瞬态 EPERM/EBUSY 做有界重试（不替代显式 close）。 */
function removeTempDir(dir) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

function listRegisteredWorktreePaths(repoDir) {
  const output = execFileSync('git', ['-C', repoDir, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
  return output
    .split(/\r?\n/u)
    .filter(line => line.startsWith('worktree '))
    .map(line => normalizeComparableWorktreePath(line.slice('worktree '.length).trim()));
}

function hasRegisteredWorktree(repoDir, targetPath) {
  return listRegisteredWorktreePaths(repoDir).includes(normalizeComparableWorktreePath(targetPath));
}

function withPrependedPath(baseEnv, dir) {
  const next = { ...baseEnv };
  const pathKeys = Object.keys(next).filter(key => key.toUpperCase() === 'PATH');
  const existing = pathKeys.map(key => next[key]).find(Boolean) ?? '';
  for (const key of pathKeys) delete next[key];
  next[process.platform === 'win32' ? 'Path' : 'PATH'] = [dir, existing].filter(Boolean).join(delimiter);
  return next;
}

function seedWorkspace(store, id, name = id) {
  const now = new Date().toISOString();
  store.run(
    `INSERT OR IGNORE INTO workspaces(id,name,kind,root_path,last_opened_at,sort_order)
     VALUES (?,?,'coding',?,?,1)`,
    id, name, `/tmp/${id}`, now,
  );
}

test('老库 V2.1 切库：生成完整私有备份、解除旧外键、保留普通项目会话并彻底移除旧 Bot/圆桌表', () => {
  const home = makeTempDir();
  try {
    // 1. 先构造模拟老库（含旧 bot_profiles / bot_sessions / bot_roundtables / execution_runs FK）。
    const dbPath = join(home, 'creaone.sqlite');
    const legacy = new DatabaseSync(dbPath);
    const now = new Date().toISOString();
    legacy.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, root_path TEXT, last_opened_at TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, title TEXT NOT NULL, scene TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, name TEXT NOT NULL, workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE);
      CREATE TABLE bot_sessions (bot_id TEXT NOT NULL REFERENCES bot_profiles(id) ON DELETE CASCADE, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, kind TEXT NOT NULL, workspace_id TEXT NOT NULL, profile_revision INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, PRIMARY KEY(bot_id, session_id));
      CREATE TABLE bot_schedules (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bot_profiles(id) ON DELETE CASCADE);
      CREATE TABLE bot_memories (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bot_profiles(id) ON DELETE CASCADE);
      CREATE TABLE bot_consultations (id TEXT PRIMARY KEY, bot_id TEXT NOT NULL REFERENCES bot_profiles(id) ON DELETE CASCADE);
      CREATE TABLE bot_usage_turns (session_id TEXT NOT NULL, turn_id TEXT NOT NULL, PRIMARY KEY(session_id, turn_id));
      CREATE TABLE bot_roundtables (id TEXT PRIMARY KEY, title TEXT NOT NULL);
      CREATE TABLE project_tasks (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', priority TEXT NOT NULL DEFAULT 'normal', due_at TEXT, status TEXT NOT NULL DEFAULT 'todo', assignee_kind TEXT NOT NULL DEFAULT 'none', assignee_id TEXT, active_run_id TEXT, linked_session_id TEXT, acceptance_criteria_json TEXT NOT NULL DEFAULT '[]', has_waivers INTEGER NOT NULL DEFAULT 0, source_kind TEXT NOT NULL DEFAULT 'manual', source_ref TEXT NOT NULL DEFAULT '', parent_id TEXT, dedupe_key TEXT, revision INTEGER NOT NULL DEFAULT 1, archived_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE execution_runs (id TEXT PRIMARY KEY, task_id TEXT, bot_id TEXT REFERENCES bot_profiles(id), schedule_id TEXT REFERENCES bot_schedules(id), scheduled_for TEXT, trigger TEXT NOT NULL, job_kind TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, assignment_revision INTEGER NOT NULL DEFAULT 0, config_snapshot_json TEXT NOT NULL DEFAULT '{}', workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE, session_id TEXT, turn_id TEXT, workflow_run_id TEXT, dag_run_id TEXT, worktree_id TEXT, worktree_path TEXT, worktree_ephemeral INTEGER NOT NULL DEFAULT 0, base_sha TEXT, target_sha TEXT, updates_schedule_cursor INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending', reason TEXT, evidence_refs_json TEXT NOT NULL DEFAULT '[]', notify_state TEXT NOT NULL DEFAULT 'pending', started_at TEXT, ended_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE execution_outbox (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES execution_runs(id) ON DELETE CASCADE, request_id TEXT NOT NULL UNIQUE, payload_json TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, receipt_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO workspaces VALUES ('ws-1', 'CreaOne', 'coding', '/tmp/ws1', '${now}', 1);
      INSERT INTO sessions VALUES ('sess-normal', 'ws-1', '普通项目对话', 'general', '${now}', '${now}');
      INSERT INTO sessions VALUES ('sess-rt', 'ws-1', '圆桌内部会话', 'general', '${now}', '${now}');
      INSERT INTO bot_profiles VALUES ('bot-old', '旧专家秘密名', 'ws-1');
      INSERT INTO bot_sessions VALUES ('bot-old', 'sess-rt', 'roundtable', 'ws-1', 1, '${now}');
      INSERT INTO bot_schedules VALUES ('sch-old', 'bot-old');
      INSERT INTO bot_roundtables VALUES ('rt-old', '旧圆桌标题');
      INSERT INTO project_tasks(id,workspace_id,title,assignee_kind,assignee_id,created_at,updated_at) VALUES ('task-1','ws-1','保留任务','bot','bot-old','${now}','${now}');
      INSERT INTO execution_runs(id,task_id,bot_id,schedule_id,trigger,job_kind,idempotency_key,workspace_id,status,created_at,updated_at) VALUES ('run-old','task-1','bot-old','sch-old','task','general','k-old','ws-1','queued','${now}','${now}');
      INSERT INTO execution_outbox(id,run_id,request_id,payload_json,state,created_at,updated_at) VALUES ('out-old','run-old','req-old','{}','pending','${now}','${now}');
    `);
    legacy.close();

    // 2. 用 Store 打开触发完整私有备份与 V2.1 切库。
    const store = new Store(home);
    assert.ok(store.preCutoverBackupPath, '应生成切库前完整私有备份');
    assert.ok(existsSync(store.preCutoverBackupPath));
    const backups = readdirSync(join(home, 'backups'));
    assert.ok(backups.some(f => f.startsWith('pre-assistant-v2-')));

    // 验证备份文件是完整非脱敏原始库。
    const backupDb = new DatabaseSync(store.preCutoverBackupPath);
    const backedUpBot = backupDb.prepare('SELECT name FROM bot_profiles WHERE id=?').get('bot-old');
    assert.equal(backedUpBot?.name, '旧专家秘密名');
    const backedUpRt = backupDb.prepare('SELECT title FROM bot_roundtables WHERE id=?').get('rt-old');
    assert.equal(backedUpRt?.title, '旧圆桌标题');
    backupDb.close();

    // 验证旧表全部移除。
    const remainingLegacy = store.all(
      "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'bot_%'",
    );
    assert.equal(remainingLegacy.length, 0);

    // 验证普通项目会话保留、圆桌内部会话清理。
    assert.ok(store.get('SELECT id FROM sessions WHERE id=?', 'sess-normal'));
    assert.equal(store.get('SELECT id FROM sessions WHERE id=?', 'sess-rt'), undefined);

    // 验证旧任务指派已解除且任务保留，旧活跃 run 和 outbox 已取消。
    const task = store.get('SELECT assignee_kind, assignee_id FROM project_tasks WHERE id=?', 'task-1');
    assert.equal(task.assignee_kind, 'none');
    assert.equal(task.assignee_id, null);
    const oldRun = store.get('SELECT status, reason FROM execution_runs WHERE id=?', 'run-old');
    assert.equal(oldRun.status, 'cancelled');
    assert.equal(oldRun.reason, 'assistant_v2_reset');
    const oldOutbox = store.get('SELECT state FROM execution_outbox WHERE id=?', 'out-old');
    assert.equal(oldOutbox.state, 'cancelled');

    // 验证已初始化唯一默认个人助手。
    const svc = new PersonalAssistantService({ store });
    try {
      const profile = svc.getProfile();
      assert.equal(profile.id, 'default');
      assert.equal(profile.name, '我的 Bot');
    } finally {
      svc.dispose();
    }
    store.close();
  } finally {
    removeTempDir(home);
  }
});

test('P1-1 持久化确认卡：单事务幂等闭环、双击不重复、过期/版本/撤销授权拦截', () => {
  const home = makeTempDir();
  let svc;
  try {
    const store = new Store(home);
    seedWorkspace(store, 'ws-a', 'CreaOne');
    seedWorkspace(store, 'ws-b', '文档库');
    svc = new PersonalAssistantService({ store });
    const homeTopic = svc.ensureHomeTopic();
    svc.updateProfile({ authorizedWorkspaceIds: ['ws-a', 'ws-b'], permissionCap: 'standard' });

    // 创建待确认项目任务草案（未显式指定目标项目）。
    const { draft, duplicate } = svc.createDraft({
      topicId: homeTopic.sessionId,
      draftKind: 'project_task',
      title: '排查超时用例',
      summary: '请在多授权项目中显式选定目标',
      payload: { description: '只读排查并给出修复方案' },
      idempotencyKey: 'idem-task-001',
    });
    assert.equal(duplicate, false);

    // 语义一致的重复 createDraft 返回同一条草案；同键不同内容必须抛出 40901 冲突。
    const dupCreate = svc.createDraft({
      topicId: homeTopic.sessionId,
      draftKind: 'project_task',
      title: '排查超时用例',
      summary: '请在多授权项目中显式选定目标',
      payload: { description: '只读排查并给出修复方案' },
      idempotencyKey: 'idem-task-001',
    });
    assert.equal(dupCreate.duplicate, true);
    assert.equal(dupCreate.draft.id, draft.id);
    assert.throws(() => svc.createDraft({
      topicId: homeTopic.sessionId,
      draftKind: 'project_task',
      title: '排查超时用例',
      payload: { description: '被篡改的不同正文' },
      idempotencyKey: 'idem-task-001',
    }), /相同请求键已被不同内容/);

    // 未指定 workspaceId 时拒绝确认（禁止盲猜首个已授权项目）。
    assert.throws(() => svc.confirmDraft(draft.id), /显式选定目标项目/);

    // 显式指定 ws-a 首次确认成功。
    const first = svc.confirmDraft(draft.id, { workspaceId: 'ws-a', expectedRevision: draft.revision });
    assert.equal(first.duplicate, false);
    assert.ok(first.taskId && first.runId && first.outboxId);

    // 模拟快速双击/重启后重复确认：幂等返回同一 taskId/runId/outboxId。
    const second = svc.confirmDraft(draft.id, { workspaceId: 'ws-a' });
    assert.equal(second.duplicate, true);
    assert.equal(second.taskId, first.taskId);
    assert.equal(second.runId, first.runId);
    assert.equal(second.outboxId, first.outboxId);
    assert.equal(store.get('SELECT count(*) AS c FROM project_tasks').c, 1);
    assert.equal(store.get('SELECT count(*) AS c FROM execution_runs').c, 1);

    // 过期草案拒绝确认。
    const { draft: expired } = svc.createDraft({
      topicId: homeTopic.sessionId,
      workspaceId: 'ws-a',
      draftKind: 'project_task',
      title: '过期任务',
      idempotencyKey: 'idem-expired',
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    assert.throws(() => svc.confirmDraft(expired.id), /过期/);

    // 确认前撤销项目授权必须拦截。
    const { draft: pendingRevoked } = svc.createDraft({
      topicId: homeTopic.sessionId,
      workspaceId: 'ws-b',
      draftKind: 'project_task',
      title: '已撤权项目任务',
      idempotencyKey: 'idem-revoked-ws',
    });
    svc.updateProfile({ authorizedWorkspaceIds: ['ws-a'] });
    assert.throws(() => svc.confirmDraft(pendingRevoked.id), /授权已被撤销/);

    svc.dispose();
    store.close();
  } finally {
    svc?.dispose();
    removeTempDir(home);
  }
});

test('P1-1 条件守望命中原子事务：同事务创建 execution_runs + outbox + 游标推进 + once_on_trigger 停用', () => {
  const home = makeTempDir();
  let svc;
  try {
    const store = new Store(home);
    seedWorkspace(store, 'ws-a', 'CreaOne');
    svc = new PersonalAssistantService({ store });
    const homeTopic = svc.ensureHomeTopic();
    svc.updateProfile({ authorizedWorkspaceIds: ['ws-a'] });

    const { watch } = svc.createWatch({
      kind: 'watch',
      title: '下一正式版发布提醒',
      prompt: '检查 GitHub Release',
      workspaceId: 'ws-a',
      originTopicId: homeTopic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 60 },
      stopPolicy: 'once_on_trigger',
      watchCondition: { baselineVersion: 'v1.3.4' },
      checkMode: 'lightweight_probe',
      idempotencyKey: 'watch-rel-1',
    });
    assert.equal(watch.enabled, true);

    // 首次命中：原子创建 execution_runs(watch_id)、execution_outbox(run_id)、推进游标、停用守望。
    const hit = svc.triggerWatch(watch.id, {
      occurrenceKey: 'rel:v1.3.5',
      summary: '发现新正式版 v1.3.5，请进行 Windows 实测',
      evidence: { version: 'v1.3.5' },
      newCondition: { baselineVersion: 'v1.3.5' },
    });
    assert.equal(hit.triggered, true);
    assert.equal(hit.duplicate, false);
    assert.equal(hit.stopped, true);
    assert.equal(hit.watch.enabled, false);
    assert.equal(hit.watch.cursorGeneration, 1);
    assert.equal(hit.watch.watchCondition.baselineVersion, 'v1.3.5');

    const runRow = store.get('SELECT watch_id, idempotency_key FROM execution_runs WHERE id=?', hit.runId);
    assert.equal(runRow.watch_id, watch.id);
    assert.equal(runRow.idempotency_key, 'rel:v1.3.5');
    const outboxRow = store.get('SELECT run_id, delivery_kind, state FROM execution_outbox WHERE id=?', hit.outboxId);
    assert.equal(outboxRow.run_id, hit.runId);
    assert.equal(outboxRow.delivery_kind, 'notification');
    assert.equal(outboxRow.state, 'pending');

    // 重复 occurrenceKey 幂等跳过，绝不重复通知。
    const dup = svc.triggerWatch(watch.id, {
      occurrenceKey: 'rel:v1.3.5',
      summary: '重复提醒',
    });
    assert.equal(dup.triggered, false);
    assert.equal(dup.duplicate, true);
    assert.equal(store.get('SELECT count(*) AS c FROM execution_outbox WHERE delivery_kind=?', 'notification').c, 1);

    svc.dispose();
    store.close();
  } finally {
    svc?.dispose();
    removeTempDir(home);
  }
});

test('P1-2 多授权项目严格隔离、撤销全链路重检、预算门禁、工具免盲猜与底座双态切换', () => {
  const home = makeTempDir();
  let svc;
  try {
    const store = new Store(home);
    seedWorkspace(store, 'ws-a', 'CreaOne');
    seedWorkspace(store, 'ws-b', '文档库');
    svc = new PersonalAssistantService({ store });
    const homeTopic = svc.ensureHomeTopic();
    const boundTopic = svc.createTopic('CreaOne 专题', null);
    svc.updateProfile({
      authorizedWorkspaceIds: ['ws-a', 'ws-b'],
      dailyTokenBudget: 1000,
      proactiveDailyCap: 1,
    });

    // 记忆隔离：personal 常驻，ws-a/ws-b 仅在显式绑定已授权项目时注入。
    const mPersonal = svc.createMemory({ kind: 'rule', scope: 'personal', title: '保真排版', content: '不改原文和数据' });
    svc.createMemory({ kind: 'experience', scope: 'ws-a', title: 'CreaOne 规则', content: 'CI 按分级跑' });
    svc.createMemory({ kind: 'experience', scope: 'ws-b', title: '文档库规则', content: '导出 DOCX 字体' });

    const personalOnly = buildAssistantMemoryContext(store, { workspaceId: null, query: 'CreaOne 文档库' });
    assert.ok(personalOnly.includes('保真排版'));
    assert.ok(!personalOnly.includes('CreaOne 规则'), '未绑定 ws-a 时不得因文本提及泄露其记忆');
    assert.ok(!personalOnly.includes('文档库规则'), '未绑定 ws-b 时不得因文本提及泄露其记忆');

    const wsAContext = buildAssistantMemoryContext(store, { workspaceId: 'ws-a', query: 'CI' });
    assert.ok(wsAContext.includes('保真排版'));
    assert.ok(wsAContext.includes('CreaOne 规则'));
    assert.ok(!wsAContext.includes('文档库规则'));

    // 敏感信息拦截与 CAS 版本冲突。
    assert.throws(() => svc.createMemory({
      kind: 'fact', scope: 'personal', title: '泄露测试', content: 'api_key=sk-1234567890abcdefghijkl',
    }), /密钥|Token/);
    assert.throws(() => svc.updateMemory(mPersonal.id, { title: '新', expectedRevision: 99 }), /并发更新/);

    // 身份提示包含已授权项目。
    const idCtx = buildAssistantIdentityContext(store, 'ws-a');
    assert.ok(idCtx.includes('我的 Bot'));
    assert.ok(idCtx.includes('CreaOne'));

    // 助手工具：多授权项目未指定 workspaceId 时返回待确认草案，绝不盲猜首个项目。
    const tools = new AssistantToolController(() => svc);
    const pendingRes = tools.requestProjectTask(
      { sessionId: homeTopic.sessionId, turnId: 'turn-1' },
      { title: '修复路径问题' },
    );
    assert.equal(pendingRes.status, 'awaiting_confirmation');
    assert.equal(pendingRes.draft.workspaceId, null);

    // 助手工具：明确指定已授权项目 ws-a 时直接幂等启动。
    const startedRes = tools.requestProjectTask(
      { sessionId: homeTopic.sessionId, turnId: 'turn-2' },
      { title: '修复 ws-a 问题', workspaceId: 'ws-a', idempotencyKey: 'direct-wsa-1' },
    );
    assert.equal(startedRes.status, 'started');
    assert.ok(startedRes.taskId);

    // 底座双态切换与恢复默认。
    const queued = svc.switchEngine(boundTopic.sessionId, 'topic', {
      harnessId: 'claude-code', providerId: '', modelId: 'sonnet', modelSource: 'native',
    });
    assert.equal(queued.topic?.queuedEngine?.harnessId, 'claude-code');
    assert.equal(queued.topic?.overrideEngine, null);
    const promoted = svc.promoteQueuedTopicEngine(boundTopic.sessionId);
    assert.equal(promoted?.overrideEngine?.harnessId, 'claude-code');
    assert.equal(promoted?.queuedEngine, null);
    const cleared = svc.clearTopicEngine(boundTopic.sessionId);
    assert.equal(cleared.overrideEngine, null);
    assert.equal(cleared.queuedEngine, null);

    // 撤销 ws-a 授权后：关联守望暂停、排队任务取消、原生会话绑定清理。
    const wsATopic = svc.createTopic('绑定 A', 'ws-a');
    store.saveHarnessBinding(wsATopic.sessionId, 'claude-code', {
      externalSessionId: 'ext-1', lastSyncedSeq: 1, receiverVersion: 1, routeId: 'r1',
    });
    const { watch: wA } = svc.createWatch({
      kind: 'watch', title: 'A 项目守望', prompt: 'check', workspaceId: 'ws-a',
      rule: { scheduleType: 'daily', time: '09:00' }, idempotencyKey: 'wa-1',
    });
    svc.updateProfile({ authorizedWorkspaceIds: ['ws-b'] });
    assert.equal(svc.repository.getWatch(wA.id)?.enabled, false);
    assert.equal(
      store.get('SELECT status FROM execution_runs WHERE id=?', startedRes.runId)?.status,
      'cancelled',
    );
    assert.equal(
      store.get('SELECT count(*) AS c FROM session_harness_bindings WHERE session_id=?', wsATopic.sessionId)?.c,
      0,
    );

    // 预算与主动频率上限检查。
    svc.repository.recordUsageTurn({
      sessionId: homeTopic.sessionId,
      turnId: 'turn-budget',
      kind: 'watch',
      usage: { inputTokens: 800, outputTokens: 300, calls: 1, durationMs: 500, costUsd: 0.1 },
    });
    const check = svc.canRunProactive('watch');
    assert.equal(check.allowed, false);

    // 确认纯项目任务仓储可用（无旧 Bot 外键报错）。
    const pcRepo = new ProjectControlRepository(store);
    const createdTask = pcRepo.createProjectTask('manual-t1', {
      workspaceId: 'ws-b', title: '普通项目待办', assigneeKind: 'none',
    });
    assert.equal(createdTask.title, '普通项目待办');

    svc.dispose();
    store.close();
  } finally {
    svc?.dispose();
    removeTempDir(home);
  }
});

test('P1-1 真实守望调度、文件/Git 探针、补偿策略、到期停用、重启幂等与通知投递闭环', async t => {
  const home = makeTempDir();
  const wsRoot = makeTempDir();
  let fakeNow = new Date('2026-12-28T09:00:00.000Z');
  const now = () => new Date(fakeNow.getTime());
  const ac = new AbortController();

  // 初始化真实 Git 仓库。
  const { execFileSync } = await import('node:child_process');
  const { writeFileSync } = await import('node:fs');
  execFileSync('git', ['init', '-b', 'main'], { cwd: wsRoot, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'pa@creaone.local'], { cwd: wsRoot, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'PA Test'], { cwd: wsRoot, stdio: 'ignore' });
  writeFileSync(join(wsRoot, 'a.txt'), 'v1\n');
  execFileSync('git', ['add', 'a.txt'], { cwd: wsRoot, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: wsRoot, stdio: 'ignore' });
  execFileSync('git', ['tag', 'v1.0.0'], { cwd: wsRoot, stdio: 'ignore' });

  let store = new Store(home);
  const ws = store.createWorkspace({ name: 'Release 项目', kind: 'coding', rootPath: wsRoot });
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const makeSvc = (s) => new PersonalAssistantService({ store: s, now, signal: ac.signal });
  const makePc = (s, pa) => {
    const agent = {
      isActive: () => false, activeTurnId: () => undefined, hasBackgroundTasks: () => false,
      abort: async () => {}, start: () => { throw new Error('unexpected'); }, acceptsInstruction: () => false,
    };
    const queues = new MessageQueues({
      store: s, agent, publish: () => {}, hasPending: () => false, acceptsInstruction: () => false,
      isBusy: () => false, checkAvailable: () => {}, startWorkflow: async () => {},
      startDag: async () => {}, editDagPrompt: () => {}, cancelQueuedDag: () => {},
      cancelQueuedExecutionRun: () => {},
    });
    return new ProjectControlService({
      home, store: s, agent, queues, assistant: pa,
      registry: { has: () => true, get: () => undefined, cachedInfo: () => undefined },
      publish: () => {}, isBusy: () => false, signal: ac.signal,
    });
  };
  let assistant;
  let pc;
  t.after(async () => {
    ac.abort();
    pc?.dispose();
    await assistant?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(wsRoot);
  });

  assistant = makeSvc(store);
  pc = makePc(store, assistant);
  const topic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [ws.id], proactiveEnabled: true, proactiveDailyCap: 20 });

  // 1. 创建 git_tag 守望（每 60 分钟，命中一次即停用）与 skip/latest 周期提醒。
  const { watch: tagWatch } = assistant.createWatch({
    kind: 'watch', title: '新版本标签守望', prompt: '发现新标签提醒我',
    workspaceId: ws.id, originTopicId: topic.sessionId,
    rule: { scheduleType: 'interval', everyMinutes: 60 },
    stopPolicy: 'once_on_trigger',
    watchCondition: { probeType: 'git_tag', lastTag: 'v1.0.0' },
    checkMode: 'lightweight_probe',
    idempotencyKey: 'watch-tag-1',
  });
  const { watch: skipWatch } = assistant.createWatch({
    kind: 'periodic', title: '跨天跳过检查', prompt: '每天提醒',
    workspaceId: ws.id, originTopicId: topic.sessionId,
    rule: { scheduleType: 'daily', time: '09:00' },
    stopPolicy: 'manual', catchUpPolicy: 'skip', notifyPolicy: 'always',
    idempotencyKey: 'watch-skip-1',
  });
  const { watch: latestWatch } = assistant.createWatch({
    kind: 'periodic', title: '停机补偿一次', prompt: '停机后只补一次',
    workspaceId: ws.id, originTopicId: topic.sessionId,
    rule: { scheduleType: 'daily', time: '09:00' },
    stopPolicy: 'manual', catchUpPolicy: 'latest', notifyPolicy: 'always',
    idempotencyKey: 'watch-latest-1',
  });
  const { watch: untilWatch } = assistant.createWatch({
    kind: 'periodic', title: '到期自动停用', prompt: '临时提醒',
    workspaceId: ws.id, originTopicId: topic.sessionId,
    rule: { scheduleType: 'interval', everyMinutes: 30 },
    stopPolicy: 'until_at',
    watchCondition: { untilAt: '2026-12-28T09:30:00.000Z' },
    notifyPolicy: 'always',
    idempotencyKey: 'watch-until-1',
  });

  // 未到期不触发。
  const early = await assistant.tickWatches();
  assert.equal(early.checked, 0);

  // 推进 60 分钟：tagWatch 到期但无新 tag，不通知并推进 next_due_at。
  fakeNow = new Date('2026-12-28T10:00:00.000Z');
  const firstTick = await assistant.tickWatches();
  assert.ok(firstTick.checked >= 1);
  assert.equal(assistant.repository.getWatch(tagWatch.id).enabled, true);
  assert.equal(assistant.repository.getWatch(untilWatch.id).enabled, false, '超过 untilAt 必须自动停用');
  assert.equal(
    store.get("SELECT count(*) AS c FROM execution_outbox WHERE delivery_kind='notification'").c,
    0,
  );

  // 真实打上新 Git Tag，并推进假时钟 60 分钟触发命中 + 投递到目标话题。
  execFileSync('git', ['tag', 'v1.1.0'], { cwd: wsRoot, stdio: 'ignore' });
  fakeNow = new Date('2026-12-28T11:00:00.000Z');
  await assistant.tickWatches();
  await pc.deliverPending();

  const afterHit = assistant.repository.getWatch(tagWatch.id);
  assert.equal(afterHit.enabled, false, 'once_on_trigger 命中后原子停用');
  const topicMsgs = store.all(
    "SELECT payload_json FROM events WHERE session_id=? AND type='assistant_message'",
    topic.sessionId,
  );
  assert.ok(topicMsgs.some(m => String(m.payload_json).includes('v1.1.0')), '通知必须真实写入目标话题');

  // 模拟停机 3 天后重启：skip 不补跑，latest 最多补跑 1 次并推进未来。
  fakeNow = new Date('2027-01-01T12:00:00.000Z');
  pc.dispose();
  await assistant.close();
  store.close();
  store = new Store(home);
  assistant = makeSvc(store);
  pc = makePc(store, assistant);
  await assistant.tickWatches();
  await pc.deliverPending();

  const skipRuns = store.all("SELECT status FROM execution_runs WHERE watch_id=?", skipWatch.id);
  assert.equal(skipRuns.filter(r => r.status === 'succeeded').length, 0, 'skip 策略不得补跑');
  const latestRuns = store.all("SELECT status FROM execution_runs WHERE watch_id=?", latestWatch.id);
  assert.equal(latestRuns.filter(r => r.status === 'succeeded').length, 1, 'latest 策略停机 3 天最多补跑 1 次');
  assert.ok(Date.parse(assistant.repository.getWatch(latestWatch.id).nextDueAt) > fakeNow.getTime());

  // 同一时间再次 tick 不重复通知（重启幂等）。
  const countBefore = store.get("SELECT count(*) AS c FROM execution_outbox WHERE delivery_kind='notification'").c;
  await assistant.tickWatches();
  assert.equal(store.get("SELECT count(*) AS c FROM execution_outbox WHERE delivery_kind='notification'").c, countBefore);

  // 暂停与恢复守望：暂停后跨越到期点绝不触发，恢复后按新到期点正常触发并投递通知。
  const { watch: pauseWatch } = assistant.createWatch({
    kind: 'periodic', title: '暂停恢复提醒', prompt: '恢复后应送达',
    workspaceId: ws.id, originTopicId: topic.sessionId,
    rule: { scheduleType: 'interval', everyMinutes: 30 },
    stopPolicy: 'once_on_trigger', notifyPolicy: 'always',
    idempotencyKey: 'watch-pause-1',
  });
  const paused = assistant.updateWatch(pauseWatch.id, { enabled: false });
  assert.equal(paused.enabled, false);
  assert.equal(paused.nextDueAt, null);
  fakeNow = new Date('2027-01-01T14:00:00.000Z');
  await assistant.tickWatches();
  await pc.deliverPending();
  assert.equal(store.all("SELECT id FROM execution_runs WHERE watch_id=?", pauseWatch.id).length, 0, '暂停期间不得触发');

  const resumed = assistant.updateWatch(pauseWatch.id, { enabled: true });
  assert.equal(resumed.enabled, true);
  fakeNow = new Date(Date.parse(resumed.nextDueAt) + 1000);
  await assistant.tickWatches();
  await pc.deliverPending();
  assert.equal(assistant.repository.getWatch(pauseWatch.id).enabled, false, '恢复后命中 once_on_trigger 停用');
  const resumedMsgs = store.all(
    "SELECT payload_json FROM events WHERE session_id=? AND type='assistant_message'",
    topic.sessionId,
  );
  assert.ok(resumedMsgs.some(m => String(m.payload_json).includes('恢复后应送达')));
});

test('P1-2 助手交办任务在目标授权项目创建独立执行会话、按所选引擎启动并把结果回流到发起话题', async t => {
  const home = makeTempDir();
  const wsRoot = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  const ws = store.createWorkspace({ name: '工程项目', kind: 'coding', rootPath: wsRoot });
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { TaskResultTracker } = await import('../src/runtime/activity-results.ts');
  t.after(() => {
    ac.abort();
    store.close();
    removeTempDir(home);
    removeTempDir(wsRoot);
  });

  const startCalls = [];
  const tracker = new TaskResultTracker();
  const active = new Set();
  const assistant = new PersonalAssistantService({ store, signal: ac.signal });
  const originTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [ws.id], permissionCap: 'standard' });

  let pc;
  const agent = {
    isActive: id => active.has(id), activeTurnId: () => undefined, hasBackgroundTasks: () => false,
    abort: async () => {}, acceptsInstruction: () => false,
    start: (sessionId, input, _a, _b, _c, execution) => {
      startCalls.push({ sessionId, input, execution });
      const turnId = `pa-turn-${startCalls.length}`;
      active.add(sessionId);
      pc.repository.bindRunTurn(execution.executionRunId, turnId, sessionId, null);
      return { turnId, ready: Promise.resolve() };
    },
  };
  const publish = (type, data) => {
    const signal = tracker.accept(type, data);
    if (type === 'turn_completed' || type === 'turn_error' || type === 'task_dispatched' || type === 'task_completed') {
      pc.observeEvent(type, data, { authoritative: true, taskResult: signal });
    } else {
      pc.observeEvent(type, data);
    }
  };
  const queues = new MessageQueues({
    store, agent, publish, hasPending: () => false, acceptsInstruction: () => false,
    isBusy: id => active.has(id), checkAvailable: () => {}, startWorkflow: async () => {},
    startDag: async () => {}, editDagPrompt: () => {}, cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: () => {},
  });
  pc = new ProjectControlService({
    home, store, agent, queues, assistant,
    registry: { has: id => id === 'creaone-native' || id === 'claude-code', get: () => undefined, cachedInfo: () => undefined },
    publish, isBusy: id => active.has(id), signal: ac.signal,
  });

  // 助手交办任务（指定 claude-code 引擎）。
  const created = assistant.createProjectTaskDirect({
    workspaceId: ws.id,
    topicId: originTopic.sessionId,
    title: '修复 Windows 路径编码',
    description: '修复并运行单测',
    idempotencyKey: 'pa-proj-1',
    autoStart: true,
    harnessId: 'claude-code',
  });
  await pc.deliverPending();

  assert.equal(startCalls.length, 1);
  const execSessionId = startCalls[0].sessionId;
  assert.notEqual(execSessionId, originTopic.sessionId, '严禁把发起话题作为项目执行会话');
  assert.equal(store.session(execSessionId).workspaceId, ws.id, '必须在目标授权项目下创建独立执行会话');
  assert.equal(startCalls[0].input.harnessId, 'claude-code', '应使用指定引擎');

  // 模拟执行会话产出一份答复并结束轮次。
  store.append(execSessionId, 'assistant', 'assistant_message', { content: '已修复路径编码并通过 12 项单测。' });
  const turnId = pc.repository.run(created.runId).turnId;
  active.delete(execSessionId);
  publish('turn_completed', { sessionId: execSessionId, turnId, finishReason: 'stop' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  await pc.deliverPending();

  assert.equal(pc.repository.task(created.taskId).status, 'pending_acceptance');
  const feedback = store.all(
    "SELECT payload_json FROM events WHERE session_id=? AND type='assistant_message'",
    originTopic.sessionId,
  );
  assert.ok(
    feedback.some(e => String(e.payload_json).includes('已修复路径编码并通过 12 项单测')),
    '终态结果摘要应回流投递回发起话题',
  );
});

test('P1-3 真实预算事件流汇总、记忆整理记账、重启保持、门禁拦截与跨日重置', async t => {
  const home = makeTempDir();
  const wsRoot = makeTempDir();
  let fakeNow = new Date('2026-12-28T10:00:00.000Z');
  const now = () => new Date(fakeNow.getTime());
  let store = new Store(home);
  const ws = store.createWorkspace({ name: '普通项目', kind: 'coding', rootPath: wsRoot });
  const normalSession = store.createSession({ workspaceId: ws.id, title: '普通对话' });
  let assistant;
  t.after(async () => {
    await assistant?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(wsRoot);
  });

  assistant = new PersonalAssistantService({ store, now });
  const topic = assistant.ensureHomeTopic();
  assistant.updateProfile({
    dailyTokenBudget: 1000,
    dailyCallBudget: 3,
    proactiveDailyCap: 1,
    memoryUpkeepDailyCap: 1,
    proactiveEnabled: true,
    memoryUpkeepEnabled: true,
    budgetExceededAction: 'block_new',
    authorizedWorkspaceIds: [ws.id],
  });

  // 通过真实 TaskUsageTracker 驱动 task_usage 事件流：普通项目会话不得计入个人助手预算。
  const { TaskUsageTracker } = await import('../src/runtime/task-usage.ts');
  const observedEvents = [];
  const tracker = new TaskUsageTracker({
    store,
    publish: (type, data) => {
      if (type === 'task_usage') {
        observedEvents.push(assistant.observeTaskUsage(data));
      }
    },
  });
  await tracker.track({ sessionId: normalSession.id, turnId: 'n-turn-1' }, false, async () => {
    tracker.before({ sessionId: normalSession.id, turnId: 'n-turn-1' }, 'main');
    tracker.record({ sessionId: normalSession.id, turnId: 'n-turn-1' }, 'main', {
      inputTokens: 9000, outputTokens: 9000,
    });
  });
  assert.ok(observedEvents.length > 0 && observedEvents.every(e => e.recorded === false), '普通项目会话真实 task_usage 事件不得计入');
  assert.equal(assistant.getUsage().totalTokens, 0);

  // 通过真实 TaskUsageTracker 驱动助手对话轮次：同轮次两次 record 按修订号覆盖，不重复累加。
  await tracker.track({ sessionId: topic.sessionId, turnId: 'a-turn-1' }, false, async () => {
    tracker.before({ sessionId: topic.sessionId, turnId: 'a-turn-1' }, 'main');
    tracker.record({ sessionId: topic.sessionId, turnId: 'a-turn-1' }, 'main', {
      inputTokens: 400, outputTokens: 200,
    });
    tracker.record({ sessionId: topic.sessionId, turnId: 'a-turn-1' }, 'main', {
      inputTokens: 50, outputTokens: 50,
    });
  });
  assert.equal(assistant.getUsage().totalTokens, 700);
  assert.equal(assistant.getUsage().calls, 1);

  // 真实执行安全记忆整理：清理过期与完全等价非固定重复记忆，保留同标题不同内容。
  assistant.createMemory({
    kind: 'fact', scope: 'personal', title: '过期记忆', content: 'old',
    expiresAt: '2026-12-27T00:00:00.000Z',
  });
  assistant.createMemory({ kind: 'rule', scope: 'personal', title: '重复规则', content: '完全相同正文', pinned: false });
  assistant.createMemory({ kind: 'rule', scope: 'personal', title: '重复规则', content: '完全相同正文', pinned: true });
  assistant.createMemory({ kind: 'rule', scope: 'personal', title: '重复规则', content: '同标题不同正文必须保留', pinned: false });
  const upkeep1 = assistant.runMemoryUpkeep();
  assert.equal(upkeep1.ran, true);
  assert.equal(upkeep1.expiredDeleted, 1);
  assert.equal(upkeep1.deduplicated, 1);
  assert.equal(assistant.runMemoryUpkeep().ran, false, '达今日记忆整理上限后必须拦截');

  // 真实守望检查一次消耗 proactiveRuns。
  assistant.createWatch({
    kind: 'periodic', title: '单次主动检查', prompt: 'check', workspaceId: ws.id, originTopicId: topic.sessionId,
    rule: { scheduleType: 'interval', everyMinutes: 15 }, notifyPolicy: 'always', idempotencyKey: 'b-watch',
  });
  fakeNow = new Date('2026-12-28T10:15:00.000Z');
  await assistant.tickWatches();
  assert.equal(assistant.canRunProactive('watch').allowed, false, '达 proactiveDailyCap 后必须拦截');

  // 模拟重启：累计用量与门禁严格保持。
  await assistant.close();
  store.close();
  store = new Store(home);
  assistant = new PersonalAssistantService({ store, now });
  assert.equal(assistant.getUsage().totalTokens, 700);
  assert.equal(assistant.getUsage().calls, 3);
  assert.equal(assistant.getUsage().exceeded, true);
  assert.throws(() => assistant.createProjectTaskDirect({
    workspaceId: ws.id, title: '超预算任务', idempotencyKey: 'over-budget-1',
  }), /预算上限/);

  // 假时钟跨天后预算自动重置。
  fakeNow = new Date('2026-12-29T10:00:00.000Z');
  assert.equal(assistant.getUsage().totalTokens, 0);
  assert.equal(assistant.getUsage().exceeded, false);
  assert.equal(assistant.canRunProactive('watch').allowed, true);
});

test('P1-4 授权撤销严格隔离无关普通项目任务，并在派发前实时复核拦截助手任务', async t => {
  const home = makeTempDir();
  const wsRoot = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  const ws = store.createWorkspace({ name: '共存项目', kind: 'coding', rootPath: wsRoot });
  const normalSession = store.createSession({ workspaceId: ws.id, title: '普通会话' });
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  t.after(() => {
    ac.abort();
    store.close();
    removeTempDir(home);
    removeTempDir(wsRoot);
  });

  const started = [];
  const active = new Set([normalSession.id]);
  let pc;
  const agent = {
    isActive: id => active.has(id), activeTurnId: () => undefined, hasBackgroundTasks: () => false,
    abort: async () => {}, acceptsInstruction: () => false,
    start: (sessionId, input, _a, _b, _c, execution) => {
      started.push({ sessionId, input, execution });
      active.add(sessionId);
      const turnId = `iso-turn-${started.length}`;
      pc.repository.bindRunTurn(execution.executionRunId, turnId, sessionId, null);
      return { turnId, ready: Promise.resolve() };
    },
  };
  let queues;
  queues = new MessageQueues({
    store, agent, publish: () => {}, hasPending: () => false, acceptsInstruction: () => false,
    isBusy: id => active.has(id), checkAvailable: () => {}, startWorkflow: async () => {},
    startDag: async () => {}, editDagPrompt: () => {}, cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: () => {},
  });
  const assistant = new PersonalAssistantService({
    store, signal: ac.signal,
    onWorkspaceRevoked: (_ids, detail) => {
      for (const r of detail.cancelledRuns) {
        if (r.sessionId) queues.removeExecutionRun(r.sessionId, r.runId, r.queueItemId);
      }
    },
  });
  pc = new ProjectControlService({
    home, store, agent, queues, assistant,
    registry: { has: () => true, get: () => undefined, cachedInfo: () => undefined },
    publish: () => {}, isBusy: id => active.has(id), signal: ac.signal,
  });

  assistant.updateProfile({ authorizedWorkspaceIds: [ws.id], permissionCap: 'standard' });

  // 同一项目内并存：1 个普通项目任务（排队中）+ 1 个助手交办任务（排队中）+ 1 个助手守望。
  const normalTask = await pc.createTask({ workspaceId: ws.id, title: '普通项目任务' });
  const normalAssigned = await pc.assignTask(normalTask.id, {
    requestId: 'normal-iso-1', expectedRevision: normalTask.revision,
    assigneeKind: 'agent', assigneeId: 'creaone-native', linkedSessionId: normalSession.id,
  });
  assert.equal(normalAssigned.status, 'queued');
  assert.equal(queues.get(normalSession.id).items.length, 1);

  const paCreated = assistant.createProjectTaskDirect({
    workspaceId: ws.id, title: '助手交办任务', idempotencyKey: 'pa-iso-1',
  });
  const { watch } = assistant.createWatch({
    kind: 'watch', title: '助手守望', prompt: 'check', workspaceId: ws.id,
    rule: { scheduleType: 'daily', time: '09:00' }, idempotencyKey: 'wa-iso-1',
  });

  // 撤销助手对该项目的授权。
  assistant.updateProfile({ authorizedWorkspaceIds: [] });

  // 断言：助手守望暂停、助手交办任务 Run/Outbox/Task 全一致取消；普通项目任务与队列完好无损。
  assert.equal(assistant.repository.getWatch(watch.id).enabled, false);
  assert.equal(pc.repository.run(paCreated.runId).status, 'cancelled');
  assert.equal(pc.repository.task(paCreated.taskId).status, 'cancelled');
  assert.equal(pc.repository.task(paCreated.taskId).activeRunId, null);

  assert.equal(pc.repository.run(normalAssigned.activeRunId).status, 'queued', '普通项目 Run 不得受撤权影响');
  assert.equal(pc.repository.task(normalTask.id).status, 'queued', '普通项目任务状态不得受撤权影响');
  assert.equal(queues.get(normalSession.id).items.length, 1, '普通项目队列项不得受撤权影响');

  // 释放普通会话后，普通项目任务可正常出队启动。
  active.delete(normalSession.id);
  queues.advance(normalSession.id);
  assert.equal(started.length, 1);
  assert.equal(started[0].sessionId, normalSession.id);
  assert.equal(pc.repository.run(normalAssigned.activeRunId).status, 'running');

  // 派发前运行时授权与只读降级复核：绕过 updateProfile 直接将库内助手降级为 read_only 后再派发，
  // deliverOutboxOnce 必须实时拦下助手任务，同时普通项目任务不受任何影响。
  assistant.updateProfile({ authorizedWorkspaceIds: [ws.id], permissionCap: 'standard' });
  const paBlocked = assistant.createProjectTaskDirect({
    workspaceId: ws.id, title: '派发前降级拦截任务', idempotencyKey: 'pa-iso-ro-1',
  });
  store.run("UPDATE assistant_profile SET permission_cap='read_only' WHERE id='default'");
  await pc.deliverPending();
  assert.equal(pc.repository.run(paBlocked.runId).status, 'failed');
  assert.equal(pc.repository.task(paBlocked.taskId).status, 'failed');
  assert.equal(pc.repository.task(paBlocked.taskId).activeRunId, null);
  assert.equal(started.length, 1, '被运行时复核拦截的助手任务不得启动引擎');

  const normalTask2 = await pc.createTask({ workspaceId: ws.id, title: '只读降级期间的普通任务' });
  const normalAssigned2 = await pc.assignTask(normalTask2.id, {
    requestId: 'normal-iso-2', expectedRevision: normalTask2.revision,
    assigneeKind: 'agent', assigneeId: 'creaone-native',
  });
  assert.equal(normalAssigned2.status, 'in_progress');
  assert.equal(started.length, 2, '助手降级只读不得影响普通项目任务正常派发');
});

test('真实 startRuntime 装配 fullTurnRunner：区分 normal/anomaly/不可解析失败与未配探针周期计划（不注入假执行器）', { timeout: 60_000 }, async t => {
  const { createKeychain } = await import('../electron/keychain.ts');
  const { startRuntime } = await import('../src/runtime/server.ts');
  const { startFakeModel } = await import('./fixtures/fake-model.mjs');

  const home = makeTempDir();
  const wsRoot = makeTempDir();
  let mode = 'normal';
  const fake = await startFakeModel({
    respond: async ({ write }) => {
      if (mode === 'normal') {
        write({ content: '```json\n{"status":"normal","summary":"构建与单测全部正常"}\n```' }, 'stop');
      } else if (mode === 'anomaly') {
        write({ content: '```json\n{"status":"anomaly","summary":"发现接口延迟激增 3 倍"}\n```' }, 'stop');
      } else {
        write({ content: '这是一段无法解析为结构化结论的自由文本' }, 'stop');
      }
      return true;
    },
  });
  let db;
  let runtime;
  t.after(async () => {
    try { db?.close(); } catch { /* 已关闭 */ }
    await runtime?.close();
    await fake.close();
    removeTempDir(home);
    removeTempDir(wsRoot);
  });

  runtime = await startRuntime({ host: createKeychain(), home });
  const raw = async (path, method = 'GET', body) => {
    const res = await fetch(runtime.config.baseUrl + path, {
      method,
      headers: { Authorization: `Bearer ${runtime.config.token}`, 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    return res.json();
  };
  const api = async (path, method = 'GET', body) => {
    const result = await raw(path, method, body);
    assert.equal(result.code, 0, result.message);
    return result.data;
  };

  // 配置默认模拟模型与已授权项目，开启主动执行。
  await api('/models', 'POST', {
    apiType: 'openai-compatible', baseUrl: fake.baseUrl, apiKey: 'smoke-secret',
    name: '测试模型', models: ['primary'], isDefault: true,
  });
  const ws = await api('/workspaces', 'POST', { name: '检查项目', kind: 'coding', rootPath: wsRoot });
  const topics = await api('/assistant/topics');
  const homeTopicId = topics.find(item => item.topicKind === 'home').sessionId;
  await api('/assistant/profile', 'PATCH', {
    authorizedWorkspaceIds: [ws.id], proactiveEnabled: true, proactiveDailyCap: 20,
    defaultHarnessId: 'creaone-native', defaultModelId: 'primary',
  });

  db = new DatabaseSync(join(home, 'creaone.sqlite'));
  const waitFor = async (predicate, label, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    assert.fail(`等待超时：${label}`);
  };

  // 场景 A：normal + on_anomaly -> 经真实 server.ts fullTurnRunner -> 0 误通知且真实记录摘要与用量。
  mode = 'normal';
  const createdA = await api('/assistant/watches', 'POST', {
    kind: 'watch', title: '正常健康检查', prompt: '请检查服务状态',
    workspaceId: ws.id, originTopicId: homeTopicId,
    rule: { scheduleType: 'interval', everyMinutes: 60 },
    stopPolicy: 'manual', checkMode: 'full_turn', notifyPolicy: 'on_anomaly',
    idempotencyKey: 'rt-ft-normal',
  });
  // 将 next_due_at 设为过去以触发真实调度器（重开 runtime 或直接 PATCH + 定时器触发）。
  db.prepare('UPDATE assistant_watches SET next_due_at=? WHERE id=?')
    .run(new Date(Date.now() - 5_000).toISOString(), createdA.watch.id);
  await runtime.close();
  runtime = await startRuntime({ host: createKeychain(), home });

  await waitFor(() => {
    const row = db.prepare('SELECT last_result_json FROM assistant_watches WHERE id=?').get(createdA.watch.id);
    return Boolean(row?.last_result_json && String(row.last_result_json).includes('构建与单测全部正常'));
  }, '场景 A 正常结论落盘');
  const watchA = (await api('/assistant/watches')).find(w => w.id === createdA.watch.id);
  assert.equal(watchA.lastResult.status, 'checked');
  assert.equal(watchA.enabled, true);
  assert.equal(
    db.prepare("SELECT count(*) AS c FROM execution_outbox WHERE delivery_kind='notification'").get().c,
    0, 'normal 结果 + on_anomaly 绝不能发送误通知',
  );
  const usageAfterA = await api('/assistant/usage');
  assert.ok(usageAfterA.calls >= 1 && usageAfterA.totalTokens > 0, '真实 full_turn 轮次必须汇总到 assistant_usage_turns');

  // 场景 B：anomaly + on_anomaly + once_on_trigger -> 原子停用并投递真实异常结论回发起话题。
  mode = 'anomaly';
  const createdB = await api('/assistant/watches', 'POST', {
    kind: 'watch', title: '异常延迟检查', prompt: '请检查接口延迟',
    workspaceId: ws.id, originTopicId: homeTopicId,
    rule: { scheduleType: 'interval', everyMinutes: 60 },
    stopPolicy: 'once_on_trigger', checkMode: 'full_turn', notifyPolicy: 'on_anomaly',
    idempotencyKey: 'rt-ft-anomaly',
  });
  db.prepare('UPDATE assistant_watches SET next_due_at=? WHERE id=?')
    .run(new Date(Date.now() - 5_000).toISOString(), createdB.watch.id);
  await runtime.close();
  runtime = await startRuntime({ host: createKeychain(), home });

  await waitFor(() => {
    const msgs = db.prepare("SELECT payload_json FROM events WHERE session_id=? AND type='assistant_message'").all(homeTopicId);
    return msgs.some(m => String(m.payload_json).includes('发现接口延迟激增 3 倍'));
  }, '场景 B 真实异常通知投递');
  const watchB = (await api('/assistant/watches')).find(w => w.id === createdB.watch.id);
  assert.equal(watchB.enabled, false, 'once_on_trigger 异常命中应停用');

  // 场景 C：不可解析输出与未配探针的 on_anomaly 周期计划 -> 显式标 failed，绝不把原 prompt 伪装成结果。
  mode = 'unparseable';
  const createdC = await api('/assistant/watches', 'POST', {
    kind: 'watch', title: '不可解析输出测试', prompt: '原任务文字绝不能冒充结果',
    workspaceId: ws.id, originTopicId: homeTopicId,
    rule: { scheduleType: 'interval', everyMinutes: 60 },
    stopPolicy: 'manual', checkMode: 'full_turn', notifyPolicy: 'on_anomaly',
    idempotencyKey: 'rt-ft-bad',
  });
  const createdD = await api('/assistant/watches', 'POST', {
    kind: 'periodic', title: '未配探针异常检查', prompt: '原周期文字绝不能冒充异常',
    workspaceId: ws.id, originTopicId: homeTopicId,
    rule: { scheduleType: 'interval', everyMinutes: 60 },
    stopPolicy: 'manual', checkMode: 'lightweight_probe', notifyPolicy: 'on_anomaly',
    idempotencyKey: 'rt-lp-missing',
  });
  db.prepare('UPDATE assistant_watches SET next_due_at=? WHERE id IN (?, ?)')
    .run(new Date(Date.now() - 5_000).toISOString(), createdC.watch.id, createdD.watch.id);
  await runtime.close();
  runtime = await startRuntime({ host: createKeychain(), home });

  await waitFor(() => {
    const rC = db.prepare("SELECT status FROM execution_runs WHERE watch_id=? AND status='failed'").get(createdC.watch.id);
    const rD = db.prepare("SELECT status FROM execution_runs WHERE watch_id=? AND status='failed'").get(createdD.watch.id);
    return Boolean(rC && rD);
  }, '场景 C 显式失败落盘');
  const msgsAfterC = db.prepare("SELECT payload_json FROM events WHERE session_id=? AND type='assistant_message'").all(homeTopicId);
  assert.ok(!msgsAfterC.some(m => String(m.payload_json).includes('原任务文字绝不能冒充结果')));
  assert.ok(!msgsAfterC.some(m => String(m.payload_json).includes('原周期文字绝不能冒充异常')));
});

test('真实 startRuntime 自动记忆整理：定期触发、有界、可暂停、预算受控与重启保持', { timeout: 30_000 }, async t => {
  const { createKeychain } = await import('../electron/keychain.ts');
  const { startRuntime } = await import('../src/runtime/server.ts');

  const home = makeTempDir();
  let fakeNow = new Date('2026-12-28T10:00:00.000Z');
  const now = () => new Date(fakeNow.getTime());
  let runtime;
  t.after(async () => {
    await runtime?.close();
    removeTempDir(home);
  });

  runtime = await startRuntime({
    host: createKeychain(), home, assistantNow: now, memoryUpkeepIntervalMs: 60_000,
  });
  const api = async (path, method = 'GET', body) => {
    const res = await fetch(runtime.config.baseUrl + path, {
      method,
      headers: { Authorization: `Bearer ${runtime.config.token}`, 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    const json = await res.json();
    assert.equal(json.code, 0, json.message);
    return json.data;
  };

  // 写入过期记忆、完全等价重复记忆与同标题不同正文记忆，开启自动整理。
  await api('/assistant/memories', 'POST', {
    kind: 'fact', scope: 'personal', title: '过期事实', content: 'old',
    expiresAt: '2026-12-27T00:00:00.000Z',
  });
  await api('/assistant/memories', 'POST', { kind: 'rule', scope: 'personal', title: '同名规则', content: '相同正文', pinned: false });
  await api('/assistant/memories', 'POST', { kind: 'rule', scope: 'personal', title: '同名规则', content: '相同正文', pinned: true });
  await api('/assistant/memories', 'POST', { kind: 'rule', scope: 'personal', title: '同名规则', content: '不同正文必须保留', pinned: false });
  const enabledProfile = await api('/assistant/profile', 'PATCH', {
    memoryUpkeepEnabled: true, memoryUpkeepDailyCap: 1,
  });
  assert.ok(enabledProfile.nextMemoryUpkeepAt, '开启自动整理后应持久化下次整理槽位');

  // 推进时钟越过槽位并重启 runtime：自动触发有界整理，清理过期与等价非固定重复，保留同标题不同内容。
  fakeNow = new Date('2026-12-28T10:02:00.000Z');
  await runtime.close();
  runtime = await startRuntime({
    host: createKeychain(), home, assistantNow: now, memoryUpkeepIntervalMs: 60_000,
  });
  const memories = await api('/assistant/memories?includeExpired=1');
  assert.equal(memories.length, 2, '过期与等价非固定重复记忆应被清理，同标题不同内容必须保留');
  assert.ok(memories.some(m => m.content === '相同正文' && m.pinned === true));
  assert.ok(memories.some(m => m.content === '不同正文必须保留'));

  const afterUpkeep = await api('/assistant/profile');
  assert.equal(afterUpkeep.lastMemoryUpkeepAt, fakeNow.toISOString());
  assert.ok(Date.parse(afterUpkeep.nextMemoryUpkeepAt) > fakeNow.getTime());
  assert.equal((await api('/assistant/usage')).memoryUpkeepRuns, 1);

  // 未到下一槽位再次重启：不得重复整理。
  await runtime.close();
  runtime = await startRuntime({
    host: createKeychain(), home, assistantNow: now, memoryUpkeepIntervalMs: 60_000,
  });
  assert.equal((await api('/assistant/usage')).memoryUpkeepRuns, 1);

  // 关闭自动整理后，nextMemoryUpkeepAt 应清空且推进时间不再触发。
  const disabled = await api('/assistant/profile', 'PATCH', { memoryUpkeepEnabled: false });
  assert.equal(disabled.nextMemoryUpkeepAt, null);
  fakeNow = new Date('2026-12-28T12:00:00.000Z');
  await runtime.close();
  runtime = await startRuntime({
    host: createKeychain(), home, assistantNow: now, memoryUpkeepIntervalMs: 60_000,
  });
  assert.equal((await api('/assistant/usage')).memoryUpkeepRuns, 1);
});

test('守望并发安全重检（编辑/暂停/删除/截止/撤权）与探针严格授权边界及 64KB 有界读取', { timeout: 30_000 }, async t => {
  const { createServer } = await import('node:http');
  const { writeFileSync } = await import('node:fs');
  const home = makeTempDir();
  const wsAuthRoot = makeTempDir();
  const wsUnauthRoot = makeTempDir();
  const outsideDir = makeTempDir();
  writeFileSync(join(outsideDir, 'secret.txt'), 'TOP_SECRET');
  writeFileSync(join(wsAuthRoot, 'ok.txt'), 'hello world');

  // 合成超大响应体本地 HTTP 服务器（100KB > 64KB 上限）。
  const httpServer = createServer((req, res) => {
    if (req.url === '/big') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: 'x'.repeat(100 * 1024) }));
      return;
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: 'https://example.com/' });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  const httpPort = httpServer.address().port;
  const httpOrigin = `http://127.0.0.1:${httpPort}`;

  const store = new Store(home);
  const wsAuth = store.createWorkspace({ name: '已授权项目', kind: 'coding', rootPath: wsAuthRoot });
  const wsUnauth = store.createWorkspace({ name: '未授权项目', kind: 'coding', rootPath: wsUnauthRoot });
  const pcRepo = new ProjectControlRepository(store);
  const unauthTask = pcRepo.createProjectTask('unauth-t1', { workspaceId: wsUnauth.id, title: '机密任务' });

  let svc;
  let secSvc;
  t.after(async () => {
    await svc?.close();
    await secSvc?.close();
    await new Promise(resolve => httpServer.close(resolve));
    store.close();
    removeTempDir(home);
    removeTempDir(wsAuthRoot);
    removeTempDir(wsUnauthRoot);
    removeTempDir(outsideDir);
  });

  // 1. 并发安全重检：检查挂起期间分别执行编辑、暂停、删除、过期、撤权 -> 0 误通知、0 覆盖。
  let fakeNow = new Date('2026-12-28T10:00:00.000Z');
  let releaseGate;
  let gateStarted;
  svc = new PersonalAssistantService({
    store,
    now: () => new Date(fakeNow.getTime()),
    probeRunner: async () => {
      gateStarted?.();
      await new Promise(resolve => { releaseGate = resolve; });
      return { status: 'anomaly', matched: true, anomaly: true, summary: '旧检查结果', newCondition: { stale: true } };
    },
  });
  const topic = svc.ensureHomeTopic();
  svc.updateProfile({ authorizedWorkspaceIds: [wsAuth.id], proactiveEnabled: true, proactiveDailyCap: 20 });

  for (const scenario of ['edit', 'pause', 'delete', 'expire', 'revoke']) {
    fakeNow = new Date('2026-12-28T10:00:00.000Z');
    svc.updateProfile({ authorizedWorkspaceIds: [wsAuth.id] });
    const { watch } = svc.createWatch({
      kind: 'watch', title: `并发-${scenario}`, prompt: 'check',
      workspaceId: wsAuth.id, originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 },
      stopPolicy: scenario === 'expire' ? 'until_at' : 'once_on_trigger',
      watchCondition: scenario === 'expire' ? { untilAt: '2026-12-28T10:15:00.000Z' } : { marker: 'new-v1' },
      idempotencyKey: `conc-${scenario}`,
    });
    fakeNow = new Date('2026-12-28T10:10:00.000Z');
    const startedPromise = new Promise(resolve => { gateStarted = resolve; });
    const tickPromise = svc.tickWatches();
    await startedPromise;

    if (scenario === 'edit') {
      svc.updateWatch(watch.id, { watchCondition: { marker: 'user-edited' } });
    } else if (scenario === 'pause') {
      svc.updateWatch(watch.id, { enabled: false });
    } else if (scenario === 'delete') {
      svc.deleteWatch(watch.id);
    } else if (scenario === 'expire') {
      fakeNow = new Date('2026-12-28T10:20:00.000Z');
    } else if (scenario === 'revoke') {
      svc.updateProfile({ authorizedWorkspaceIds: [] });
    }
    releaseGate();
    await tickPromise;

    assert.equal(
      store.get('SELECT count(*) AS c FROM execution_outbox WHERE run_id IN (SELECT id FROM execution_runs WHERE watch_id=?)', watch.id).c,
      0, `并发场景 ${scenario} 不得写入误通知`,
    );
    if (scenario === 'edit') {
      assert.equal(svc.repository.getWatch(watch.id).watchCondition.marker, 'user-edited', '旧检查不得覆盖用户新条件');
    }
  }

  // 2. 探针严格授权边界与 64KB 有界读取。
  svc.updateProfile({ authorizedWorkspaceIds: [wsAuth.id], proactiveEnabled: true, proactiveDailyCap: 50 });
  secSvc = new PersonalAssistantService({ store, now: () => new Date(fakeNow.getTime()) });
  const checkFailure = async (watchInput, expectedPattern) => {
    const { watch } = secSvc.createWatch({
      kind: 'watch', title: '边界检查', prompt: 'check',
      originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 },
      ...watchInput,
    });
    fakeNow = new Date(Date.parse(watch.nextDueAt) + 1000);
    await secSvc.tickWatches();
    const latest = secSvc.repository.getWatch(watch.id);
    assert.equal(latest.lastResult?.status, 'failed', `应显式失败：${watchInput.idempotencyKey}`);
    assert.match(String(latest.lastResult?.error ?? ''), expectedPattern);
    // 校验完立即暂停本条边界用例守望，避免干扰后续用例。
    secSvc.updateWatch(watch.id, { enabled: false });
  };

  // 文件探针：拒绝绝对路径与 ../ 越界逃逸。
  await checkFailure({
    workspaceId: wsAuth.id, idempotencyKey: 'sec-abs',
    watchCondition: { probeType: 'file_exists', path: join(outsideDir, 'secret.txt') },
  }, /相对路径|越界/);
  await checkFailure({
    workspaceId: wsAuth.id, idempotencyKey: 'sec-dotdot',
    watchCondition: { probeType: 'file_contains', path: '../outside/secret.txt', pattern: 'SECRET' },
  }, /越界|相对路径|无效/);

  // 任务探针：即使 watch.workspaceId === null 也必须拒绝未授权项目任务。
  await checkFailure({
    workspaceId: null, idempotencyKey: 'sec-task-unauth',
    watchCondition: { probeType: 'workspace_task_status', taskId: unauthTask.id },
  }, /未获授权/);

  // HTTP 探针：拒绝无授权目标、拒绝重定向跳出、超过 64KB 有界中止。
  await checkFailure({
    workspaceId: wsAuth.id, idempotencyKey: 'sec-http-no-allow',
    watchCondition: { probeType: 'http_json', url: `${httpOrigin}/`, allowInsecureLocalhost: true },
  }, /缺少明确授权/);
  await checkFailure({
    workspaceId: wsAuth.id, idempotencyKey: 'sec-http-big',
    watchCondition: {
      probeType: 'http_json', url: `${httpOrigin}/big`,
      allowedOrigins: [httpOrigin], allowInsecureLocalhost: true, jsonPath: 'data',
    },
  }, /有界上限|65536/);
  await checkFailure({
    workspaceId: wsAuth.id, idempotencyKey: 'sec-http-redirect',
    watchCondition: {
      probeType: 'http_status', url: `${httpOrigin}/redirect`,
      allowedOrigins: [httpOrigin], allowInsecureLocalhost: true,
    },
  }, /redirect|重定向|fetch/i);
});

test('真实 startRuntime 下普通项目任务独立性、记忆与双态底座状态完整', { timeout: 30_000 }, async t => {
  const { createKeychain } = await import('../electron/keychain.ts');
  const { startRuntime } = await import('../src/runtime/server.ts');
  const home = makeTempDir();
  const wsRoot = makeTempDir();
  let runtime;
  t.after(async () => {
    await runtime?.close();
    removeTempDir(home);
    removeTempDir(wsRoot);
  });

  runtime = await startRuntime({ host: createKeychain(), home });
  const api = async (path, method = 'GET', body) => {
    const res = await fetch(runtime.config.baseUrl + path, {
      method,
      headers: { Authorization: `Bearer ${runtime.config.token}`, 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    const json = await res.json();
    assert.equal(json.code, 0, json.message);
    return json.data;
  };

  const ws = await api('/workspaces', 'POST', { name: '独立项目', kind: 'coding', rootPath: wsRoot });
  const projMem = await api('/memories', 'POST', { scope: 'project', workspaceId: ws.id, title: '项目规范', content: '保持单测绿灯' });
  const normalTask = await api('/project-tasks', 'POST', { workspaceId: ws.id, title: '普通项目任务', description: '保持独立' });
  await api('/assistant/profile', 'PATCH', { authorizedWorkspaceIds: [ws.id], permissionCap: 'standard' });
  const topic = await api('/assistant/topics', 'POST', { title: '独立测试话题', workspaceId: ws.id });
  const engineRes = await api(`/assistant/topics/${topic.sessionId}/engine`, 'POST', {
    scope: 'topic', engine: { harnessId: 'claude-code', providerId: '', modelId: 'sonnet', modelSource: 'native' },
  });
  assert.equal(engineRes.topic.queuedEngine.harnessId, 'claude-code');

  // 撤销助手授权并降级为只读。
  await api('/assistant/profile', 'PATCH', { authorizedWorkspaceIds: [], permissionCap: 'read_only' });

  // 普通项目记忆、任务及助手话题待生效底座切换状态均完整无损。
  const mems = await api('/memories?workspaceId=' + encodeURIComponent(ws.id));
  assert.ok(mems.some(m => m.id === projMem.id && m.content === '保持单测绿灯'));
  const fetchedTask = await api(`/project-tasks/${normalTask.id}`);
  assert.equal(fetchedTask.status, 'todo');
  assert.equal(fetchedTask.title, '普通项目任务');
  const topics = await api('/assistant/topics');
  const fetchedTopic = topics.find(item => item.sessionId === topic.sessionId);
  assert.equal(fetchedTopic.queuedEngine.harnessId, 'claude-code');
});

test('P1 自然语言提醒工具 manageWatch 契约推导、矛盾拦截与 normal + always 真实通知', { timeout: 60_000 }, async t => {
  const { createKeychain } = await import('../electron/keychain.ts');
  const { startRuntime } = await import('../src/runtime/server.ts');
  const { startFakeModel } = await import('./fixtures/fake-model.mjs');

  const home = makeTempDir();
  const wsRoot = makeTempDir();
  let fakeNow = new Date('2026-12-28T08:00:00.000Z');
  const now = () => new Date(fakeNow.getTime());

  // 1. 先验证工具推导与规则冲突校验（纯提醒不拉模型、重复提醒不首次即停）。
  let store;
  let svc;
  let db;
  let fake;
  let runtime;
  t.after(async () => {
    await svc?.close();
    try { db?.close(); } catch { /* 已关闭 */ }
    try { store?.close(); } catch { /* 已关闭 */ }
    await runtime?.close();
    await fake?.close();
    removeTempDir(home);
    removeTempDir(wsRoot);
  });
  store = new Store(home);
  const ws = store.createWorkspace({ name: '提醒项目', kind: 'coding', rootPath: wsRoot });
  svc = new PersonalAssistantService({
    store, now,
    fullTurnRunner: async () => { throw new Error('纯提醒绝不能拉起完整检查模型'); },
  });
  const topic = svc.ensureHomeTopic();
  svc.updateProfile({ authorizedWorkspaceIds: [ws.id], proactiveEnabled: true, proactiveDailyCap: 20 });
  const tools = new AssistantToolController(() => svc);

  // 普通重复每天提醒（不传 checkMode/notifyPolicy/stopPolicy）。
  const daily = tools.manageWatch(
    { sessionId: topic.sessionId, turnId: 't-daily' },
    {
      action: 'create', kind: 'periodic', title: '每日站会提醒', prompt: '上午 9 点开站会',
      timezone: 'UTC', rule: { scheduleType: 'daily', time: '09:00' },
    },
  );
  assert.equal(daily.watch.checkMode, 'lightweight_probe');
  assert.equal(daily.watch.notifyPolicy, 'always');
  assert.equal(daily.watch.stopPolicy, 'manual');
  assert.equal(daily.watch.watchCondition.reminderOnly, true);

  // 假时钟连跑两天，均成功触发提醒、不拉模型、且不首次即停。
  fakeNow = new Date('2026-12-28T09:00:00.000Z');
  const day1 = await svc.tickWatches();
  assert.equal(day1.triggered, 1);
  assert.equal(svc.repository.getWatch(daily.watch.id).enabled, true, '每天重复提醒不得首次即停');
  fakeNow = new Date('2026-12-29T09:00:00.000Z');
  const day2 = await svc.tickWatches();
  assert.equal(day2.triggered, 1);
  assert.equal(svc.repository.getWatch(daily.watch.id).enabled, true);

  // 条件守望默认 once_on_trigger + on_anomaly。
  const condWatch = tools.manageWatch(
    { sessionId: topic.sessionId, turnId: 't-cond' },
    {
      action: 'create', kind: 'watch', title: '文件守望', prompt: '检查标记',
      workspaceId: ws.id, rule: { scheduleType: 'interval', everyMinutes: 30 },
      watchCondition: { probeType: 'file_exists', path: 'flag.txt' },
    },
  );
  assert.equal(condWatch.watch.checkMode, 'lightweight_probe');
  assert.equal(condWatch.watch.notifyPolicy, 'on_anomaly');
  assert.equal(condWatch.watch.stopPolicy, 'once_on_trigger');

  // 矛盾意图必须 40001 拦截。
  assert.throws(() => tools.manageWatch(
    { sessionId: topic.sessionId, turnId: 't-bad-1' },
    {
      action: 'create', kind: 'periodic', title: '矛盾纯提醒', prompt: 'x',
      reminderOnly: true, checkMode: 'full_turn', rule: { scheduleType: 'daily', time: '09:00' },
    },
  ), { code: 40001 });
  assert.throws(() => tools.manageWatch(
    { sessionId: topic.sessionId, turnId: 't-bad-2' },
    {
      action: 'create', kind: 'periodic', title: '缺探针异常通知', prompt: 'x',
      checkMode: 'lightweight_probe', notifyPolicy: 'on_anomaly', rule: { scheduleType: 'daily', time: '09:00' },
    },
  ), { code: 40001 });
  assert.throws(() => tools.manageWatch(
    { sessionId: topic.sessionId, turnId: 't-bad-3' },
    {
      action: 'create', kind: 'watch', title: '缺截止时间', prompt: 'x',
      stopPolicy: 'until_at', rule: { scheduleType: 'interval', everyMinutes: 30 },
    },
  ), { code: 40001 });
  await svc.close();
  store.close();

  // 2. 真实 startRuntime 验证 normal + always 必通知，而 normal + on_anomaly 静默。
  fake = await startFakeModel({
    respond: async ({ write }) => {
      write({ content: '```json\n{"status":"normal","summary":"今日全部指标正常"}\n```' }, 'stop');
      return true;
    },
  });
  runtime = await startRuntime({ host: createKeychain(), home });
  const api = async (path, method = 'GET', body) => {
    const res = await fetch(runtime.config.baseUrl + path, {
      method,
      headers: { Authorization: `Bearer ${runtime.config.token}`, 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    const json = await res.json();
    assert.equal(json.code, 0, json.message);
    return json.data;
  };
  await api('/models', 'POST', {
    apiType: 'openai-compatible', baseUrl: fake.baseUrl, apiKey: 'smoke-secret',
    name: '测试模型', models: ['primary'], isDefault: true,
  });
  await api('/assistant/profile', 'PATCH', {
    authorizedWorkspaceIds: [ws.id], proactiveEnabled: true, proactiveDailyCap: 20,
    defaultHarnessId: 'creaone-native', defaultModelId: 'primary',
  });
  const topics = await api('/assistant/topics');
  const homeTopicId = topics.find(item => item.topicKind === 'home').sessionId;
  const alwaysCheck = await api('/assistant/watches', 'POST', {
    kind: 'periodic', title: '每日正常汇报', prompt: '汇报当前状态',
    workspaceId: ws.id, originTopicId: homeTopicId,
    rule: { scheduleType: 'interval', everyMinutes: 60 },
    stopPolicy: 'manual', checkMode: 'full_turn', notifyPolicy: 'always',
    idempotencyKey: 'ft-normal-always',
  });
  db = new DatabaseSync(join(home, 'creaone.sqlite'));
  db.prepare('UPDATE assistant_watches SET next_due_at=? WHERE id=?')
    .run(new Date(Date.now() - 5_000).toISOString(), alwaysCheck.watch.id);
  await runtime.close();
  runtime = await startRuntime({ host: createKeychain(), home });

  const deadline = Date.now() + 15_000;
  let notified = false;
  while (Date.now() < deadline) {
    const msgs = db.prepare("SELECT payload_json FROM events WHERE session_id=? AND type='assistant_message'").all(homeTopicId);
    if (msgs.some(m => String(m.payload_json).includes('今日全部指标正常'))) {
      notified = true;
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 60));
  }
  assert.equal(notified, true, 'full_turn 返回 normal 且 notifyPolicy=always 时必须如实发送通知');
});

test('A08 完整链路：工具创建草案 → 原话题内确认 → 独立项目执行 → 停止/撤销与回流闭环', async t => {
  const home = makeTempDir();
  const wsARoot = makeTempDir();
  const wsBRoot = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  const wsA = store.createWorkspace({ name: 'Alpha', kind: 'coding', rootPath: wsARoot });
  const wsB = store.createWorkspace({ name: 'Beta', kind: 'coding', rootPath: wsBRoot });
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { TaskResultTracker } = await import('../src/runtime/activity-results.ts');
  t.after(() => {
    ac.abort();
    store.close();
    removeTempDir(home);
    removeTempDir(wsARoot);
    removeTempDir(wsBRoot);
  });

  const started = [];
  const active = new Set();
  const tracker = new TaskResultTracker();
  let pc;
  const agent = {
    isActive: id => active.has(id), activeTurnId: () => undefined, hasBackgroundTasks: () => false,
    abort: async id => { active.delete(id); return true; }, acceptsInstruction: () => false,
    start: (sessionId, input, _a, _b, _c, execution) => {
      started.push({ sessionId, input, execution });
      active.add(sessionId);
      const turnId = `flow-turn-${started.length}`;
      pc.repository.bindRunTurn(execution.executionRunId, turnId, sessionId, null);
      return { turnId, ready: Promise.resolve() };
    },
  };
  const publish = (type, data) => {
    const signal = tracker.accept(type, data);
    if (type === 'turn_completed' || type === 'turn_error' || type === 'task_dispatched' || type === 'task_completed') {
      pc.observeEvent(type, data, { authoritative: true, taskResult: signal });
    } else {
      pc.observeEvent(type, data);
    }
  };
  const queues = new MessageQueues({
    store, agent, publish, hasPending: () => false, acceptsInstruction: () => false,
    isBusy: id => active.has(id), checkAvailable: () => {}, startWorkflow: async () => {},
    startDag: async () => {}, editDagPrompt: () => {}, cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: () => {},
  });
  const assistant = new PersonalAssistantService({ store, signal: ac.signal });
  pc = new ProjectControlService({
    home, store, agent, queues, assistant,
    registry: { has: () => true, get: () => undefined, cachedInfo: () => undefined },
    publish, isBusy: id => active.has(id), signal: ac.signal,
  });
  const tools = new AssistantToolController(() => assistant);
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id], permissionCap: 'standard' });

  // 分支 1：多项目未指明目标 -> 工具创建待确认草案 -> 话题内确认 -> 中途停止/撤销。
  const d1 = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'flow-1' },
    { title: '可撤销任务', description: '测试中途停止', idempotencyKey: 'flow-cancel-1' },
  );
  assert.equal(d1.status, 'awaiting_confirmation');
  assert.equal(assistant.listDrafts(homeTopic.sessionId)[0].status, 'pending');
  const confirmed1 = assistant.confirmDraft(d1.draft.id, { expectedRevision: d1.draft.revision, workspaceId: wsA.id });
  await pc.deliverPending();
  assert.notEqual(started[0].sessionId, homeTopic.sessionId);
  assert.equal(store.session(started[0].sessionId).workspaceId, wsA.id);
  const cancelled = await pc.cancelTask(confirmed1.taskId, pc.repository.task(confirmed1.taskId).revision, '用户在对话中停止/撤销');
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.activeRunId, null);

  // 分支 2：工具创建草案 -> 话题内选 wsB 确认 -> 独立会话完成 -> 回流结果摘要到发起话题。
  const d2 = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'flow-2' },
    { title: '交付回流任务', description: '执行并回流', idempotencyKey: 'flow-done-1' },
  );
  const confirmed2 = assistant.confirmDraft(d2.draft.id, { expectedRevision: d2.draft.revision, workspaceId: wsB.id });
  for (let i = 0; i < 20 && started.length < 2; i += 1) {
    await pc.deliverPending();
    if (started.length < 2) await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(started.length, 2, '第二个草案确认后应在 wsB 创建独立执行会话启动');
  const execSession2 = started[1].sessionId;
  assert.equal(store.session(execSession2).workspaceId, wsB.id);
  store.append(execSession2, 'assistant', 'assistant_message', { content: 'Beta 项目交付已完成。' });
  const turn2 = pc.repository.run(confirmed2.runId).turnId;
  active.delete(execSession2);
  publish('turn_completed', { sessionId: execSession2, turnId: turn2, finishReason: 'stop' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  await pc.deliverPending();

  assert.equal(pc.repository.task(confirmed2.taskId).status, 'pending_acceptance');
  const feedback = store.all(
    "SELECT payload_json FROM events WHERE session_id=? AND type='assistant_message'",
    homeTopic.sessionId,
  );
  assert.ok(feedback.some(e => String(e.payload_json).includes('Beta 项目交付已完成')));
});

test('P1 单一权威底座路由：带旧 composer 参数的 A → B → 恢复默认、运行中旧轮快照保持、排队/stopAndSend、多话题隔离与普通项目独立', { timeout: 60_000 }, async t => {
  const { createKeychain } = await import('../electron/keychain.ts');
  const { startRuntime } = await import('../src/runtime/server.ts');
  const { startFakeModel } = await import('./fixtures/fake-model.mjs');

  const hits = [];
  let holdFirstA = false;
  let releaseFirstA;
  let firstAEnteredResolve;
  const firstAEntered = new Promise(resolve => { firstAEnteredResolve = resolve; });

  const fakeA = await startFakeModel({
    respond: async ({ body, write }) => {
      hits.push({ target: 'A', model: body?.model ?? '' });
      if (holdFirstA) {
        holdFirstA = false;
        firstAEnteredResolve();
        await new Promise(resolve => { releaseFirstA = resolve; });
      }
      write({ content: 'reply-from-A' }, 'stop');
      return true;
    },
  });
  const fakeB = await startFakeModel({
    respond: async ({ body, write }) => {
      hits.push({ target: 'B', model: body?.model ?? '' });
      write({ content: 'reply-from-B' }, 'stop');
      return true;
    },
  });

  const home = makeTempDir();
  const wsRoot = makeTempDir();
  let runtime;
  t.after(async () => {
    releaseFirstA?.();
    await runtime?.close();
    await fakeA.close();
    await fakeB.close();
    removeTempDir(home);
    removeTempDir(wsRoot);
  });

  runtime = await startRuntime({ host: createKeychain(), home });
  const raw = async (path, method = 'GET', body) => {
    const res = await fetch(runtime.config.baseUrl + path, {
      method,
      headers: { Authorization: `Bearer ${runtime.config.token}`, 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    return res.json();
  };
  const api = async (path, method = 'GET', body) => {
    const result = await raw(path, method, body);
    assert.equal(result.code, 0, result.message);
    return result.data;
  };
  const waitFor = async (predicate, label, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    assert.fail(`等待超时：${label}`);
  };

  // 注册两个真实内置供应商：Provider A（默认）与 Provider B（fake-model 固定校验 smoke-secret）。
  const providerA = await api('/models', 'POST', {
    apiType: 'openai-compatible', baseUrl: fakeA.baseUrl, apiKey: 'smoke-secret',
    name: '供应商A', models: ['model-a'], isDefault: true,
  });
  const providerB = await api('/models', 'POST', {
    apiType: 'openai-compatible', baseUrl: fakeB.baseUrl, apiKey: 'smoke-secret',
    name: '供应商B', models: ['model-b'], isDefault: false,
  });
  const ws = await api('/workspaces', 'POST', { name: '普通项目', kind: 'coding', rootPath: wsRoot });

  // 默认底座留空（跟随系统默认 Provider A / model-a），检验恢复默认时不会残留旧 sessions 表的 B。
  await api('/assistant/profile', 'PATCH', {
    defaultHarnessId: 'creaone-native',
    defaultProviderId: '',
    defaultModelId: '',
    defaultModelSource: 'default',
  });

  const initialTopics = await api('/assistant/topics');
  const homeTopicId = initialTopics.find(item => item.topicKind === 'home').sessionId;
  const topic2 = await api('/assistant/topics', 'POST', { title: '独立话题2' });

  // 1. 禁止旧 /sessions/:id/harness 绕过单一权威路由。
  const bypassRes = await raw(`/sessions/${homeTopicId}/harness`, 'POST', {
    harnessId: 'creaone-native', providerId: providerB.id, modelId: 'model-b',
  });
  assert.equal(bypassRes.code, 40001, '助手话题必须拒绝旧 /sessions/:id/harness 绕过');

  // 2. 禁止无效自由文本模型名与空厂商共享连接。
  const badFreeText = await raw(`/assistant/topics/${homeTopicId}/engine`, 'POST', {
    scope: 'topic',
    engine: { harnessId: 'creaone-native', providerId: '', modelId: '不存在的自由文本模型', modelSource: 'native' },
  });
  assert.equal(badFreeText.code, 40001, '内置无效自由文本模型必须被拒绝');
  const badEmptyProvider = await raw(`/assistant/topics/${homeTopicId}/engine`, 'POST', {
    scope: 'topic',
    engine: { harnessId: 'claude-code', providerId: '', modelId: 'model-b', modelSource: 'creaone' },
  });
  assert.equal(badEmptyProvider.code, 40001, '外部 creaone 来源缺少 providerId 必须被拒绝');

  // 3. 初始轮次 A：刻意在 POST /messages 携带旧 composer 参数（指向 Provider B），实际必须命中 A。
  holdFirstA = true;
  const sentA = await api(`/sessions/${homeTopicId}/messages`, 'POST', {
    content: '第一轮走默认 A',
    harnessId: 'creaone-native',
    providerId: providerB.id,
    modelId: 'model-b',
    modelSource: 'native',
  });
  await firstAEntered;
  assert.equal(hits.length, 1);
  assert.equal(hits[0].target, 'A');
  assert.equal(hits[0].model, 'model-a');

  // 4. 在旧轮 A 运行中切换本话题到 B：runningEngine 必须保持 A，nextEngine/queuedEngine 必须是 B。
  const switchedB = await api(`/assistant/topics/${homeTopicId}/engine`, 'POST', {
    scope: 'topic',
    engine: { harnessId: 'creaone-native', providerId: providerB.id, modelId: 'model-b', modelSource: 'native' },
  });
  assert.equal(switchedB.topic.runningEngine?.turnId, sentA.turnId);
  assert.equal(switchedB.topic.runningEngine?.providerId, providerA.id);
  assert.equal(switchedB.topic.runningEngine?.modelId, 'model-a');
  assert.equal(switchedB.topic.queuedEngine?.providerId, providerB.id);
  assert.equal(switchedB.topic.nextEngine?.modelId, 'model-b');

  // 5. 运行中排队一条刻意携带旧参数 A 的消息；放行旧轮 A 后，出队必须按 B 执行！
  await api(`/sessions/${homeTopicId}/queue`, 'POST', {
    content: '排队消息带旧参数 A，应按 B 执行',
    harnessId: 'creaone-native',
    providerId: providerA.id,
    modelId: 'model-a',
    modelSource: 'native',
  });
  releaseFirstA();
  await waitFor(() => hits.length >= 2, '排队消息出队执行到 B');
  assert.equal(hits[1].target, 'B');
  assert.equal(hits[1].model, 'model-b');

  const afterBTopics = await api('/assistant/topics');
  const homeAfterB = afterBTopics.find(item => item.sessionId === homeTopicId);
  assert.equal(homeAfterB.queuedEngine, null, '排队底座提交后应推进并清空 queuedEngine');
  assert.equal(homeAfterB.overrideEngine?.providerId, providerB.id);
  assert.equal(homeAfterB.lastExecutedEngine?.providerId, providerB.id);

  // 6. 话题隔离：话题 2 发送（带干扰参数 B）仍应按全局默认 A 执行。
  await api(`/sessions/${topic2.sessionId}/messages`, 'POST', {
    content: '话题2应保持默认 A',
    harnessId: 'creaone-native',
    providerId: providerB.id,
    modelId: 'model-b',
  });
  await waitFor(() => hits.length >= 3, '话题2 执行完成');
  assert.equal(hits[2].target, 'A');
  assert.equal(hits[2].model, 'model-a');

  // 7. 恢复默认：主话题清除覆盖后，即使 sessions 表残留上次 B，发消息带旧参数 B 也必须回到系统默认 A。
  const cleared = await api(`/assistant/topics/${homeTopicId}/engine`, 'DELETE');
  assert.equal(cleared.overrideEngine, null);
  assert.equal(cleared.queuedEngine, null);
  assert.equal(cleared.lastExecutedEngine?.providerId, providerB.id);
  assert.equal(cleared.nextEngine?.harnessId, 'creaone-native');
  assert.equal(cleared.nextEngine?.modelId, '');

  await waitFor(async () => {
    const t = (await api('/assistant/topics')).find(item => item.sessionId === homeTopicId);
    return t && t.runningEngine === null;
  }, '等待主话题空闲');
  holdFirstA = true;
  const resumedA = await api(`/sessions/${homeTopicId}/messages`, 'POST', {
    content: '恢复默认后发消息带旧参数 B',
    harnessId: 'creaone-native',
    providerId: providerB.id,
    modelId: 'model-b',
  });
  await waitFor(() => hits.length >= 4, '恢复默认后执行到 A');
  assert.equal(hits[3].target, 'A');
  assert.equal(hits[3].model, 'model-a');

  // 7b. stopAndSend：运行中携带旧参数 B 提交停止当前轮并发送，仍必须走权威默认 A。
  const qBeforeStop = await api(`/sessions/${homeTopicId}/queue`);
  const op = await api(`/sessions/${homeTopicId}/turn-input`, 'POST', {
    requestId: 'req-pa-stop-and-send',
    expectedTurnId: resumedA.turnId,
    expectedQueueRevision: qBeforeStop.revision,
    input: {
      content: 'stopAndSend 带旧参数 B，应按权威默认 A 执行',
      harnessId: 'creaone-native',
      providerId: providerB.id,
      modelId: 'model-b',
    },
  });
  assert.ok(op);
  releaseFirstA?.();
  await waitFor(() => hits.length >= 5, 'stopAndSend 启动新轮');
  assert.equal(hits[4].target, 'A');
  assert.equal(hits[4].model, 'model-a');

  // 8. 验证普通项目会话发送行为完全不变：显式指定 Provider B 仍命中 B。
  const normalSession = await api('/sessions', 'POST', { workspaceId: ws.id, title: '普通项目会话' });
  await api(`/sessions/${normalSession.id}/messages`, 'POST', {
    content: '普通项目显式选 B',
    harnessId: 'creaone-native',
    providerId: providerB.id,
    modelId: 'model-b',
  });
  await waitFor(() => hits.length >= 6, '普通项目会话执行到 B');
  assert.equal(hits[5].target, 'B');
  assert.equal(hits[5].model, 'model-b');
});

test('P0-01 含圆桌发言/产物外键、dispatching outbox、active_run_id 与仅剩旧记忆表的老库安全切库与一致备份', async t => {
  const { existsSync, writeFileSync } = await import('node:fs');
  const { DatabaseConnection } = await import('../src/storage/database-connection.ts');
  const { migrate } = await import('../src/storage/schema.ts');

  // 样本 A：带真实圆桌发言外键引用、产物、dispatching outbox 与旧任务 active_run_id。
  const homeA = makeTempDir();
  t.after(() => removeTempDir(homeA));
  const rawA = new DatabaseSync(join(homeA, 'creaone.sqlite'));
  rawA.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, root_path TEXT, last_opened_at TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id), title TEXT NOT NULL, scene TEXT NOT NULL DEFAULT 'coding', permission_mode TEXT NOT NULL DEFAULT 'standard', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE bot_sessions (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, bot_id TEXT, kind TEXT NOT NULL);
    CREATE TABLE bot_roundtables (id TEXT PRIMARY KEY, title TEXT NOT NULL);
    CREATE TABLE bot_roundtable_rounds (id TEXT PRIMARY KEY, roundtable_id TEXT NOT NULL REFERENCES bot_roundtables(id) ON DELETE CASCADE);
    CREATE TABLE bot_roundtable_turns (id TEXT PRIMARY KEY, round_id TEXT NOT NULL REFERENCES bot_roundtable_rounds(id) ON DELETE CASCADE, member_session_id TEXT NOT NULL REFERENCES sessions(id));
    CREATE TABLE bot_roundtable_artifacts (id TEXT PRIMARY KEY, roundtable_id TEXT NOT NULL REFERENCES bot_roundtables(id) ON DELETE CASCADE, content TEXT NOT NULL);
    CREATE TABLE project_tasks (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id), title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', priority TEXT NOT NULL DEFAULT 'normal', due_at TEXT, status TEXT NOT NULL, assignee_kind TEXT NOT NULL DEFAULT 'none', assignee_id TEXT, active_run_id TEXT, linked_session_id TEXT, acceptance_criteria_json TEXT NOT NULL DEFAULT '[]', has_waivers INTEGER NOT NULL DEFAULT 0, source_kind TEXT NOT NULL DEFAULT 'manual', source_ref TEXT NOT NULL DEFAULT '', parent_id TEXT, dedupe_key TEXT, revision INTEGER NOT NULL DEFAULT 1, archived_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE execution_runs (id TEXT PRIMARY KEY, task_id TEXT, bot_id TEXT REFERENCES bot_profiles(id), schedule_id TEXT, trigger TEXT NOT NULL, job_kind TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, assignment_revision INTEGER NOT NULL DEFAULT 0, config_snapshot_json TEXT NOT NULL DEFAULT '{}', workspace_id TEXT NOT NULL REFERENCES workspaces(id), session_id TEXT REFERENCES sessions(id), turn_id TEXT, workflow_run_id TEXT, dag_run_id TEXT, worktree_id TEXT, worktree_path TEXT, worktree_ephemeral INTEGER NOT NULL DEFAULT 0, base_sha TEXT, target_sha TEXT, updates_schedule_cursor INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, reason TEXT, evidence_refs_json TEXT NOT NULL DEFAULT '[]', notify_state TEXT NOT NULL DEFAULT 'pending', started_at TEXT, ended_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE execution_outbox (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES execution_runs(id) ON DELETE CASCADE, request_id TEXT NOT NULL UNIQUE, payload_json TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, receipt_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    INSERT INTO workspaces VALUES ('ws-keep', '普通项目', 'coding', NULL, '2026-12-01T00:00:00.000Z', 1);
    INSERT INTO sessions VALUES ('sess-keep', 'ws-keep', '普通会话', 'coding', 'standard', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
    INSERT INTO sessions VALUES ('sess-rt', 'ws-keep', '圆桌会话', 'coding', 'standard', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
    INSERT INTO bot_profiles VALUES ('bot-old', '旧Bot');
    INSERT INTO bot_sessions VALUES ('sess-rt', 'bot-old', 'roundtable');
    INSERT INTO bot_roundtables VALUES ('rt-1', '旧圆桌');
    INSERT INTO bot_roundtable_rounds VALUES ('rd-1', 'rt-1');
    INSERT INTO bot_roundtable_turns VALUES ('turn-1', 'rd-1', 'sess-rt');
    INSERT INTO bot_roundtable_artifacts VALUES ('art-1', 'rt-1', '历史产物');
    INSERT INTO project_tasks(id,workspace_id,title,status,assignee_kind,assignee_id,active_run_id,revision,updated_at,created_at) VALUES ('task-legacy', 'ws-keep', '旧Bot任务', 'in_progress', 'bot', 'bot-old', 'run-legacy', 1, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
    INSERT INTO project_tasks(id,workspace_id,title,status,assignee_kind,assignee_id,active_run_id,revision,updated_at,created_at) VALUES ('task-normal', 'ws-keep', '普通任务', 'in_progress', 'agent', 'creaone-native', 'run-normal', 1, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
    INSERT INTO execution_runs VALUES ('run-legacy', 'task-legacy', 'bot-old', NULL, 'task', 'general', 'k-legacy', 1, '{}', 'ws-keep', NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, 0, 'running', NULL, '[]', 'pending', NULL, NULL, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
    INSERT INTO execution_runs VALUES ('run-normal', 'task-normal', NULL, NULL, 'task', 'general', 'k-normal', 1, '{}', 'ws-keep', 'sess-keep', NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, 0, 'running', NULL, '[]', 'pending', NULL, NULL, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
    INSERT INTO execution_outbox VALUES ('out-disp', 'run-legacy', 'req-disp', '{}', 'dispatching', 1, NULL, '{}', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
  `);
  rawA.close();

  const conn = new DatabaseConnection(homeA, migrate);
  assert.ok(conn.preCutoverBackupPath && existsSync(conn.preCutoverBackupPath), '必须生成一致私有备份');
  const backupVerify = new DatabaseSync(conn.preCutoverBackupPath, { readOnly: true });
  assert.equal(backupVerify.prepare('PRAGMA quick_check').get().quick_check, 'ok');
  assert.equal(backupVerify.prepare('SELECT count(*) AS c FROM bot_roundtable_turns').get().c, 1);
  backupVerify.close();

  assert.deepEqual(conn.db.prepare('PRAGMA foreign_key_check').all(), [], '切库后外键检查必须零违规');
  assert.equal(conn.get("SELECT count(*) AS c FROM sessions WHERE id='sess-keep'").c, 1);
  assert.equal(conn.get("SELECT count(*) AS c FROM sessions WHERE id='sess-rt'").c, 0);
  const taskLegacy = conn.get("SELECT status, active_run_id AS activeRunId, assignee_kind AS assigneeKind FROM project_tasks WHERE id='task-legacy'");
  assert.equal(taskLegacy.activeRunId, null, '被取消旧 run 关联的 active_run_id 必须释放');
  assert.equal(taskLegacy.status, 'todo');
  assert.equal(taskLegacy.assigneeKind, 'none');
  const taskNormal = conn.get("SELECT status, active_run_id AS activeRunId FROM project_tasks WHERE id='task-normal'");
  assert.equal(taskNormal.activeRunId, 'run-normal', '普通项目活动任务不得被误改');
  assert.equal(conn.get("SELECT state FROM execution_outbox WHERE id='out-disp'").state, 'cancelled');
  conn.close();

  // 二次启动不得重复切库备份。
  const conn2 = new DatabaseConnection(homeA, migrate);
  assert.equal(conn2.preCutoverBackupPath, undefined);
  conn2.close();

  // 样本 B：仅剩 bot_memories 残余旧表时仍须触发一致备份与清理。
  const homeB = makeTempDir();
  t.after(() => removeTempDir(homeB));
  const rawB = new DatabaseSync(join(homeB, 'creaone.sqlite'));
  rawB.exec('CREATE TABLE bot_memories (id TEXT PRIMARY KEY, content TEXT NOT NULL); INSERT INTO bot_memories VALUES (\'m1\', \'old\');');
  rawB.close();
  const connB = new DatabaseConnection(homeB, migrate);
  assert.ok(connB.preCutoverBackupPath && existsSync(connB.preCutoverBackupPath));
  assert.equal(connB.get("SELECT count(*) AS c FROM sqlite_master WHERE type='table' AND name='bot_memories'").c, 0);
  connB.close();

  // 样本 C：注入 backups 路径为文件（阻止建目录/备份）时必须立即中止切库，原旧表不被修改。
  const homeC = makeTempDir();
  t.after(() => removeTempDir(homeC));
  const rawC = new DatabaseSync(join(homeC, 'creaone.sqlite'));
  rawC.exec('CREATE TABLE bot_profiles (id TEXT PRIMARY KEY); INSERT INTO bot_profiles VALUES (\'keep-me\');');
  rawC.close();
  writeFileSync(join(homeC, 'backups'), 'not-a-dir');
  assert.throws(() => new DatabaseConnection(homeC, migrate), /备份|backups|EEXIST/i);
  const checkC = new DatabaseSync(join(homeC, 'creaone.sqlite'), { readOnly: true });
  assert.equal(checkC.prepare('SELECT count(*) AS c FROM bot_profiles').get().c, 1);
  checkC.close();
});

test('P0-02 助手交办 Git 任务使用独立可写工作树隔离执行（保留未提交改动与 AGENTS.md），目录缺失阻断派发', async t => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync, readFileSync, writeFileSync } = await import('node:fs');
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');
  const { GitCheckpoints } = await import('../src/storage/git-checkpoints.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const { PermissionGate } = await import('../src/runtime/permission-gate.ts');
  const { NativeAdapter } = await import('../src/runtime/harnesses/native-adapter.ts');
  const { HarnessRegistry } = await import('../src/runtime/harnesses/registry.ts');

  const home = makeTempDir();
  const repoDir = makeTempDir();
  let store;
  let assistant;
  t.after(async () => {
    await assistant?.close();
    try { store?.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(repoDir);
  });

  // 初始化真实 Git 仓库，含初始提交、AGENTS.md 与未提交本地修改。
  execFileSync('git', ['init'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@creaone.local'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  writeFileSync(join(repoDir, 'AGENTS.md'), '# Project Rules\n');
  writeFileSync(join(repoDir, 'app.txt'), 'v1\n');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });
  writeFileSync(join(repoDir, 'app.txt'), 'dirty-local\n');

  store = new Store(home);
  const ws = store.createWorkspace({ name: '隔离仓库', kind: 'coding', rootPath: repoDir });
  assistant = new PersonalAssistantService({ store });
  assistant.updateProfile({ authorizedWorkspaceIds: [ws.id], permissionCap: 'standard' });

  const capturedCwds = [];
  const fakeLoop = {
    isActive: () => false,
    run: () => {},
  };
  const fakeNative = {
    id: 'creaone-native',
    loop: fakeLoop,
    select: () => ({ id: 'm1', provider: { id: 'p1', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', models: ['m1'] } }),
    run: (req) => {
      capturedCwds.push(req.cwd);
      return Promise.resolve();
    },
  };
  const registry = new HarnessRegistry([new NativeAdapter(fakeNative.loop, store, { select: fakeNative.select })], () => ({}));
  const router = new SessionRouter({
    store,
    native: fakeNative,
    registry,
    checkpoints: new GitCheckpoints(store, home),
    snapshots: new Snapshots(store, home),
    gate: new PermissionGate(store, () => {}),
    publish: () => {},
  });
  const queues = new MessageQueues({
    store, agent: router, publish: () => {},
    hasPending: () => false, isBusy: () => false, checkAvailable: () => {},
    startWorkflow: async () => {},
  });
  const pc = new ProjectControlService({
    store, agent: router, queues, registry, publish: () => {},
    isBusy: () => false, signal: new AbortController().signal, home, assistant,
  });

  const direct = assistant.createProjectTaskDirect({
    workspaceId: ws.id, title: '隔离执行测试', description: '请只在工作树内修改', idempotencyKey: 'wt-iso-1',
  });
  await pc.deliverPending();
  const run = pc.repository.run(direct.runId);
  const outboxErr = store.get('SELECT state, last_error FROM execution_outbox WHERE run_id=?', direct.runId);
  assert.ok(run.worktreeId && run.worktreePath && run.worktreeBranch && run.worktreeBaseTree,
    `必须持久化完整工作树信息，实际 run=${JSON.stringify({ status: run.status, reason: run.reason, worktreeId: run.worktreeId, worktreePath: run.worktreePath })}, outbox=${JSON.stringify(outboxErr)}`);
  assert.ok(existsSync(run.worktreePath));
  assert.ok(existsSync(join(run.worktreePath, 'AGENTS.md')), '隔离工作树应保留项目 AGENTS.md');
  assert.equal(readFileSync(join(repoDir, 'app.txt'), 'utf8'), 'dirty-local\n', '原工作区内容不得被改动');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(capturedCwds.length, 1, '实际启动次数应为 1');
  assert.equal(capturedCwds[0], run.worktreePath, `实际执行 cwd 必须为隔离工作树，实际=${capturedCwds[0]}，预期=${run.worktreePath}`);

  // 验证工作树目录被意外删除时阻断启动，绝不回退直接修改原目录。
  const run2 = assistant.createProjectTaskDirect({
    workspaceId: ws.id, title: '缺失工作树阻断', description: 'test', idempotencyKey: 'wt-iso-2',
  });
  const fakeMissing = join(home, 'nonexistent-wt');
  store.run('UPDATE execution_runs SET worktree_path=? WHERE id=?', fakeMissing, run2.runId);
  await pc.deliverPending();
  assert.equal(pc.repository.run(run2.runId).status, 'failed');
  assert.equal(capturedCwds.length, 1, '工作树目录消失时不得启动执行');
});

test('P0-03、P1-01、P1-02、P1-05、P1-06、P1-07、P1-08 综合复现回归', async t => {
  const { AssistantToolController } = await import('../src/runtime/assistant-tools.ts');
  const { EventStreams } = await import('../src/runtime/event-stream.ts');
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');

  const home = makeTempDir();
  const wsARoot = makeTempDir();
  const wsBRoot = makeTempDir();
  let fakeNow = new Date('2026-12-28T10:00:00.000Z');
  const now = () => new Date(fakeNow.getTime());
  const store = new Store(home);
  let assistantRef;
  let batchSvcRef;
  let pcRef;
  t.after(async () => {
    pcRef?.dispose();
    await assistantRef?.close();
    await batchSvcRef?.close();
    store.close();
    removeTempDir(home);
    removeTempDir(wsARoot);
    removeTempDir(wsBRoot);
  });
  const wsA = store.createWorkspace({ name: '项目A', kind: 'coding', rootPath: wsARoot });
  const wsB = store.createWorkspace({ name: '项目B', kind: 'coding', rootPath: wsBRoot });
  const assistant = new PersonalAssistantService({ store, now });
  assistantRef = assistant;
  const tools = new AssistantToolController(() => assistant);
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id], permissionCap: 'standard', proactiveEnabled: false });

  // P0-03：同键先建待确认草案，再调直接执行必须抛 40901 且旧草案与任务数不变；支持长标题与长正文。
  const oldDraft = assistant.createDraft({
    topicId: homeTopic.sessionId, draftKind: 'project_task',
    title: 'old', summary: 'old body', payload: { description: 'old body' },
    idempotencyKey: 'conflict-key-1',
  });
  assert.throws(() => assistant.createProjectTaskDirect({
    workspaceId: wsA.id, title: 'new', description: 'new body', idempotencyKey: 'conflict-key-1',
  }), /待确认草案/);
  assert.equal(assistant.repository.getDraft(oldDraft.draft.id).status, 'pending');
  assert.equal(store.get('SELECT count(*) AS c FROM project_tasks').c, 0);

  const longTitle = '标'.repeat(220);
  const longDesc = '正'.repeat(3000);
  const longRes = assistant.createProjectTaskDirect({
    workspaceId: wsA.id, title: longTitle, description: longDesc, idempotencyKey: 'long-key-1',
  });
  assert.equal(longRes.draft.title.length, 220);
  assert.equal(longRes.draft.summary.length, 2000, '摘要应独立截断至 2000 字符');
  assert.equal(store.get('SELECT description FROM project_tasks WHERE id=?', longRes.taskId).description.length, 3000, '执行正文必须完整保留');

  // 同轮同名跨项目请求不碰撞。
  const crossA = tools.requestProjectTask({ sessionId: homeTopic.sessionId, turnId: 't-same' }, { title: '同名任务', workspaceId: wsA.id, description: 'A' });
  const crossB = tools.requestProjectTask({ sessionId: homeTopic.sessionId, turnId: 't-same' }, { title: '同名任务', workspaceId: wsB.id, description: 'B' });
  assert.notEqual(crossA.taskId, crossB.taskId);

  // P1-02：强制 expectedRevision；双固定及同标题不同内容不被整理误删。
  const m1 = assistant.createMemory({ kind: 'fact', scope: 'personal', title: '偏好', content: '内容1', pinned: true });
  assistant.createMemory({ kind: 'fact', scope: 'personal', title: '偏好', content: '内容2', pinned: true });
  assert.throws(() => assistant.updateMemory(m1.id, { title: '无版本更新' }), /expectedRevision|invalid_type|Required/i);
  assistant.runMemoryUpkeep();
  assert.equal(assistant.listMemories().filter(m => m.title === '偏好').length, 2, '同标题不同内容双固定记忆必须全部保留');

  // P1-01：撤权隐藏管理列表、禁洗白为 personal、阻止未投递通知回流、重授后恢复。
  const memA = assistant.createMemory({ kind: 'fact', scope: wsA.id, title: 'A内部', content: 'secretA' });
  const wA = assistant.createWatch({
    kind: 'periodic', title: 'A提醒', prompt: 'p', workspaceId: wsA.id, originTopicId: homeTopic.sessionId,
    rule: { scheduleType: 'interval', everyMinutes: 60 }, notifyPolicy: 'always', idempotencyKey: 'w-a-revoke',
  }).watch;
  const triggered = assistant.repository.triggerWatchAtomic(wA.id, { occurrenceKey: 'occ-rev-1', summary: '应被撤权拦截' }, fakeNow);
  assert.equal(triggered.triggered, true);

  assistant.updateProfile({ authorizedWorkspaceIds: [wsB.id] });
  assert.equal(assistant.listMemories({ scope: wsA.id }).length, 0, '撤权后管理列表不得暴露 A 记忆');
  assert.equal(assistant.listMemories().some(m => m.id === memA.id), false);
  assert.throws(() => assistant.updateMemory(memA.id, { scope: 'personal', expectedRevision: memA.revision }), /撤销/);

  // P1-01 & P1-04：投递器拦截已撤权通知；合法通知走 session 级 assistant_message。
  const streams = new EventStreams();
  const capturedSSE = [];
  const pc = new ProjectControlService({
    store, agent: { isActive: () => false }, queues: { get: () => ({ items: [] }) },
    registry: { has: () => true },
    publish: (type, data, replayTurnId, eventId, createdAt) => {
      capturedSSE.push({ type, data, eventId });
      streams.publish(type, data, replayTurnId, eventId, createdAt);
    },
    isBusy: () => false, signal: new AbortController().signal, home, assistant,
  });
  pcRef = pc;
  await pc.deliverPending();
  assert.equal(store.get('SELECT state FROM execution_outbox WHERE id=?', triggered.outboxId).state, 'failed', '撤权项目通知不得投递');

  // 重新授权 A -> 原记忆恢复可见。
  assistant.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id] });
  assert.equal(assistant.listMemories({ scope: wsA.id }).length, 1);

  // P1-04：合法通知精准推给 homeTopic 的 assistant_message。
  const wOk = assistant.createWatch({
    kind: 'periodic', title: 'B提醒', prompt: 'p', workspaceId: wsB.id, originTopicId: homeTopic.sessionId,
    rule: { scheduleType: 'interval', everyMinutes: 60 }, notifyPolicy: 'always', idempotencyKey: 'w-b-sse',
  }).watch;
  const trigOk = assistant.repository.triggerWatchAtomic(wOk.id, { occurrenceKey: 'occ-ok-1', summary: '正常回流' }, fakeNow);
  await pc.deliverPending();
  assert.equal(store.get('SELECT state FROM execution_outbox WHERE id=?', trigOk.outboxId).state, 'dispatched');
  assert.ok(capturedSSE.some(ev => ev.type === 'assistant_message' && ev.data.sessionId === homeTopic.sessionId));

  // P1-05：全局暂停下工具诚实返回 globalPaused；同轮等价单次提醒幂等去重；单次触发后 enabled=false。
  assistant.updateProfile({ proactiveEnabled: false });
  const r1 = tools.manageWatch(
    { sessionId: homeTopic.sessionId, turnId: 't-once' },
    { action: 'create', reminderOnly: true, title: '单次闹钟', prompt: '喝水', rule: { scheduleType: 'once', runAt: '2026-12-28T11:00:00.000Z' } },
  );
  const r2 = tools.manageWatch(
    { sessionId: homeTopic.sessionId, turnId: 't-once' },
    { action: 'create', reminderOnly: true, title: '单次闹钟', prompt: '喝水', rule: { scheduleType: 'once', runAt: '2026-12-28T11:00:00.000Z' } },
  );
  assert.equal(r1.globalPaused, true);
  assert.equal(r2.duplicate, true, '同轮等价提醒必须幂等去重');

  // 全局关闭时推进时间不推进 next_due_at。
  const beforeDue = r1.watch.nextDueAt;
  fakeNow = new Date('2026-12-28T11:05:00.000Z');
  await assistant.tickWatches();
  assert.equal(assistant.repository.getWatch(r1.watch.id).nextDueAt, beforeDue);

  // 开启全局开关触发单次提醒后，enabled=false 且 nextDueAt=null。
  assistant.updateProfile({ proactiveEnabled: true });
  await assistant.tickWatches();
  const endedOnce = assistant.repository.getWatch(r1.watch.id);
  assert.equal(endedOnce.enabled, false);
  assert.equal(endedOnce.nextDueAt, null);

  // P1-06：同批两项，挂起第一项期间暂停第二项，第二项探针调用次数为 0。
  let probe2Calls = 0;
  let releaseFirstProbe;
  const firstEntered = new Promise(resolve => {
    const svcBatch = new PersonalAssistantService({
      store, now,
      probeRunner: async (w) => {
        if (w.id === wBatch1.id) {
          resolve();
          await new Promise(r => { releaseFirstProbe = r; });
          return { status: 'normal', matched: false, summary: 'ok1' };
        }
        probe2Calls += 1;
        return { status: 'normal', matched: false, summary: 'ok2' };
      },
    });
    t.mock.method(globalThis, 'setTimeout', globalThis.setTimeout);
    Object.assign(globalThis, { __paBatchSvc: svcBatch });
    batchSvcRef = svcBatch;
  });
  const wBatch1 = assistant.createWatch({
    kind: 'watch', title: '批1', prompt: 'p', workspaceId: wsA.id, originTopicId: homeTopic.sessionId,
    rule: { scheduleType: 'interval', everyMinutes: 10 }, watchCondition: { probeType: 'file_exists', path: 'a' },
    idempotencyKey: 'batch-1',
  }).watch;
  const wBatch2 = assistant.createWatch({
    kind: 'watch', title: '批2', prompt: 'p', workspaceId: wsA.id, originTopicId: homeTopic.sessionId,
    rule: { scheduleType: 'interval', everyMinutes: 10 }, watchCondition: { probeType: 'file_exists', path: 'b' },
    idempotencyKey: 'batch-2',
  }).watch;
  store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', '2026-12-28T10:59:00.000Z', wBatch1.id);
  store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', '2026-12-28T11:00:00.000Z', wBatch2.id);
  const batchSvc = globalThis.__paBatchSvc;
  delete globalThis.__paBatchSvc;
  const tickPromise = batchSvc.tickWatches();
  await firstEntered;
  batchSvc.updateWatch(wBatch2.id, { enabled: false });
  releaseFirstProbe();
  await tickPromise;
  assert.equal(probe2Calls, 0, '同批等待期间已暂停的第二项不得再启动探针');

  // P1-07：已知成本 2 美元混入未知成本记录时 costUsd=null, costIncomplete=true, knownCostUsd=2, exceeded=true；confirmDraft 抛 42901。
  assistant.updateProfile({ dailyCostBudgetUsd: 1, budgetExceededAction: 'block_new' });
  assistant.repository.recordUsageTurn({ sessionId: homeTopic.sessionId, turnId: 'u-cost-1', usage: { calls: 1, costUsd: 2 } }, fakeNow);
  assistant.repository.recordUsageTurn({ sessionId: homeTopic.sessionId, turnId: 'u-cost-2', usage: { calls: 1, costUsd: null } }, fakeNow);
  const sum = assistant.getUsage(fakeNow);
  assert.equal(sum.costUsd, null);
  assert.equal(sum.costIncomplete, true);
  assert.equal(sum.knownCostUsd, 2);
  assert.equal(sum.exceeded, true);
  const draftOver = assistant.createDraft({
    topicId: homeTopic.sessionId, workspaceId: wsA.id, draftKind: 'project_task',
    title: '超限确认拦截', payload: { description: 'd' }, idempotencyKey: 'over-budget-1',
  }).draft;
  assert.throws(() => assistant.confirmDraft(draftOver.id, { workspaceId: wsA.id }), /预算上限/);

  // P1-08：过期草案确认抛 40901 后持久落库为 expired（绝不回滚回 pending）。
  const expiredDraft = assistant.createDraft({
    topicId: homeTopic.sessionId, workspaceId: wsA.id, draftKind: 'project_task',
    title: '过期持久落库', payload: { description: 'd' }, idempotencyKey: 'exp-persist-1',
    expiresAt: '2026-12-28T10:00:00.000Z',
  }).draft;
  assert.throws(() => assistant.confirmDraft(expiredDraft.id, { workspaceId: wsA.id }), /过期/);
  assert.equal(assistant.repository.getDraft(expiredDraft.id).status, 'expired', '过期状态必须已持久化不得回滚');
});

test('R01：Git 严格探测失败（无效 .git 文件 / 超时）在新建与补绑会话均阻断派发，正常 Git 与普通目录不受影响', async t => {
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { execFileSync } = await import('node:child_process');
  const { writeFileSync, readdirSync } = await import('node:fs');
  const { join } = await import('node:path');

  const home = makeTempDir();
  const badGitDir = makeTempDir();
  const timeoutDir = makeTempDir();
  const goodGitDir = makeTempDir();
  const plainDir = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  t.after(() => {
    ac.abort();
    store.close();
    for (const d of [home, badGitDir, timeoutDir, goodGitDir, plainDir]) removeTempDir(d);
  });

  // 1. 格式无效的 .git 文件（Git 退出码 128：fatal: invalid gitfile format）
  writeFileSync(join(badGitDir, '.git'), 'not-a-valid-git-file\n');
  writeFileSync(join(badGitDir, 'keep.txt'), 'original-bad');
  // 2. 模拟超时目录
  writeFileSync(join(timeoutDir, 'keep.txt'), 'original-timeout');
  // 3. 正常 Git 仓库
  writeFileSync(join(goodGitDir, 'README.md'), 'hello git');
  execFileSync('git', ['-C', goodGitDir, 'init', '-q']);
  execFileSync('git', ['-C', goodGitDir, 'add', '.']);
  execFileSync('git', ['-C', goodGitDir, '-c', 'user.name=T', '-c', 'user.email=t@t.local', 'commit', '-qm', 'init']);
  // 4. 普通非 Git 目录
  writeFileSync(join(plainDir, 'notes.txt'), 'plain');

  const wsBad = store.createWorkspace({ name: 'BadGit', kind: 'coding', rootPath: badGitDir });
  const wsTimeout = store.createWorkspace({ name: 'TimeoutGit', kind: 'coding', rootPath: timeoutDir });
  const wsGood = store.createWorkspace({ name: 'GoodGit', kind: 'coding', rootPath: goodGitDir });
  const wsPlain = store.createWorkspace({ name: 'PlainDir', kind: 'coding', rootPath: plainDir });

  const started = [];
  const active = new Set();
  let pc;
  const agent = {
    isActive: id => active.has(id), activeTurnId: () => undefined, hasBackgroundTasks: () => false,
    abort: async id => { active.delete(id); return true; }, acceptsInstruction: () => false,
    start: (sessionId, input, _a, _b, _c, execution) => {
      const run = pc.repository.run(execution.executionRunId);
      started.push({ sessionId, input, run });
      return { turnId: `r01-turn-${started.length}`, ready: Promise.resolve() };
    },
  };
  const queues = new MessageQueues({
    store, agent, publish() {}, hasPending: () => false, acceptsInstruction: () => false,
    isBusy: id => active.has(id), checkAvailable: () => {}, startWorkflow: async () => {},
    startDag: async () => {}, editDagPrompt: () => {}, cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: () => {},
  });
  const assistant = new PersonalAssistantService({ store, signal: ac.signal });
  const { detectGitRepoStrictAsync } = await import('../src/storage/git-checkpoints.ts');
  pc = new ProjectControlService({
    home, store, agent, queues, assistant,
    registry: { has: () => true, get: () => undefined, cachedInfo: () => undefined },
    publish() {}, isBusy: id => active.has(id), signal: ac.signal,
    detectGitRepoStrict: async (root, signal) => {
      if (root === wsTimeout.rootPath) throw new Error('Git 仓库探测超时（模拟）');
      return detectGitRepoStrictAsync(root, signal);
    },
  });
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [wsBad.id, wsTimeout.id, wsGood.id, wsPlain.id], permissionCap: 'standard' });

  const makeCase = async (wsId, key, prebindSession) => {
    const res = assistant.createProjectTaskDirect({
      workspaceId: wsId, topicId: homeTopic.sessionId, title: `R01-${key}`, description: '执行任务', idempotencyKey: `r01-${key}`,
    });
    if (prebindSession) {
      const s = store.createSession({ workspaceId: wsId, title: `预绑定-${key}`, harnessId: 'creaone-native', permissionMode: 'standard' });
      pc.repository.bindRunSession(res.runId, s.id, res.taskId);
    }
    await pc.deliverPending();
    return res;
  };

  // 新建会话分支：无效 .git 与超时必须阻断，启动数=0、任务失败释放占用、原目录无改动。
  const badNew = await makeCase(wsBad.id, 'bad-new', false);
  const timeoutNew = await makeCase(wsTimeout.id, 'timeout-new', false);
  // 补绑已有会话分支：无效 .git 与超时同样必须阻断。
  const badRebind = await makeCase(wsBad.id, 'bad-rebind', true);
  const timeoutRebind = await makeCase(wsTimeout.id, 'timeout-rebind', true);

  assert.equal(started.length, 0, '探测失败场景严禁启动引擎');
  for (const res of [badNew, timeoutNew, badRebind, timeoutRebind]) {
    assert.equal(pc.repository.run(res.runId).status, 'failed');
    assert.equal(pc.repository.task(res.taskId).status, 'failed');
    assert.equal(pc.repository.task(res.taskId).activeRunId, null);
    assert.equal(pc.repository.outbox(res.outboxId).state, 'failed');
    assert.match(pc.repository.run(res.runId).reason, /探测项目 Git 仓库失败/);
  }
  assert.deepEqual(readdirSync(badGitDir).sort(), ['.git', 'keep.txt']);
  assert.deepEqual(readdirSync(timeoutDir).sort(), ['keep.txt']);

  // 正常 Git 仓库创建隔离工作树，普通非 Git 目录附加提示并执行。
  const goodNew = await makeCase(wsGood.id, 'good-new', false);
  const plainNew = await makeCase(wsPlain.id, 'plain-new', false);
  assert.equal(started.length, 2, '正常 Git 与普通目录应正常派发');
  assert.ok(pc.repository.run(goodNew.runId).worktreePath, '正常 Git 项目必须创建隔离工作树');
  assert.equal(pc.repository.run(plainNew.runId).worktreePath, null);
  assert.match(started[1].input.content, /非 Git 目录/);
});

test('R02：守望改绑 B 后撤销 A、删守望、投递期间撤权与重启重放均不得投递已撤权 A 通知，合法 B 仅送达 1 次', async t => {
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const home = makeTempDir();
  const wsARoot = makeTempDir();
  const wsBRoot = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  const wsA = store.createWorkspace({ name: 'Alpha', kind: 'coding', rootPath: wsARoot });
  const wsB = store.createWorkspace({ name: 'Beta', kind: 'coding', rootPath: wsBRoot });
  t.after(() => {
    ac.abort();
    store.close();
    for (const d of [home, wsARoot, wsBRoot]) removeTempDir(d);
  });

  const liveMessages = [];
  const assistant = new PersonalAssistantService({ store, signal: ac.signal });
  const queues = new MessageQueues({
    store, agent: { isActive: () => false }, publish() {}, hasPending: () => false, acceptsInstruction: () => false,
    isBusy: () => false, checkAvailable: () => {}, startWorkflow: async () => {},
    startDag: async () => {}, editDagPrompt: () => {}, cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: () => {},
  });
  const pc = new ProjectControlService({
    home, store, queues, assistant,
    agent: { isActive: () => false, activeTurnId: () => undefined, hasBackgroundTasks: () => false, abort: async () => false, acceptsInstruction: () => false, start: () => { throw new Error('不应启动'); } },
    registry: { has: () => true, get: () => undefined, cachedInfo: () => undefined },
    publish: (type, data) => { if (type === 'assistant_message') liveMessages.push(data); },
    isBusy: () => false, signal: ac.signal,
  });
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id], permissionCap: 'standard', proactiveEnabled: true });

  // A 命中守望生成待投递通知，但即使通知 payload 缺失或被篡改 workspaceId 也不得绕过 run.workspace_id。
  const wA = assistant.createWatch({
    kind: 'watch', title: 'A守望', prompt: '检查 A', workspaceId: wsA.id, originTopicId: homeTopic.sessionId,
    rule: { scheduleType: 'interval', everyMinutes: 10 }, idempotencyKey: 'r02-a',
  }).watch;
  const trigA = assistant.repository.triggerWatchAtomic(wA.id, {
    occurrenceKey: 'r02-occ-a', summary: 'A 敏感摘要', notifyPayload: { workspaceId: wsB.id },
  });
  // 验证写入时已强制锁定为运行来源 A。
  assert.equal(pc.repository.outbox(trigA.outboxId).payload.workspaceId, wsA.id);

  // 改绑守望到 B，然后撤销 A。
  assistant.updateWatch(wA.id, { workspaceId: wsB.id, expectedRevision: trigA.watch.revision });
  assistant.updateProfile({ authorizedWorkspaceIds: [wsB.id] });

  await pc.deliverPending();
  assert.equal(pc.repository.outbox(trigA.outboxId).state, 'failed');
  assert.equal(pc.repository.run(trigA.runId).notifyState, 'failed');
  const eventsAfterA = store.all("SELECT id, payload_json FROM events WHERE session_id=? AND type='assistant_message'", homeTopic.sessionId);
  assert.equal(eventsAfterA.length, 0, '改绑后撤权 A 不得写入任何历史消息');
  assert.equal(liveMessages.length, 0, '改绑后撤权 A 不得广播任何实时消息');

  // 合法 B 命中 -> 删除守望 -> 投递 B（B 仍授权，只送达一次；重复 deliverPending 不再重复）。
  const wB = assistant.createWatch({
    kind: 'watch', title: 'B守望', prompt: '检查 B', workspaceId: wsB.id, originTopicId: homeTopic.sessionId,
    rule: { scheduleType: 'interval', everyMinutes: 10 }, idempotencyKey: 'r02-b',
  }).watch;
  const trigB = assistant.repository.triggerWatchAtomic(wB.id, { occurrenceKey: 'r02-occ-b', summary: 'B 正常摘要' });
  assistant.deleteWatch(wB.id);
  await pc.deliverPending();
  await pc.deliverPending();
  assert.equal(pc.repository.outbox(trigB.outboxId).state, 'dispatched');
  assert.equal(pc.repository.run(trigB.runId).notifyState, 'notified');
  const eventsAfterB = store.all("SELECT id, payload_json FROM events WHERE session_id=? AND type='assistant_message'", homeTopic.sessionId);
  assert.equal(eventsAfterB.length, 1);
  assert.match(String(eventsAfterB[0].payload_json), /B 正常摘要/);
  assert.equal(liveMessages.length, 1);

  // 直接模拟单事务原子核验重放：已 dispatched 的通知返回 skipped，不重复写入或广播。
  const replay = pc.repository.deliverNotificationAtomic(trigB.outboxId, `notify-${trigB.outboxId}`, new Date().toISOString());
  assert.equal(replay.status, 'skipped');
});

test('R03/R04/R05/R07/R10：守望幂等冲突与 activeNow、草案摘要指纹、autoStart=false、偏移时间归一与无上限缺价成本', async t => {
  const home = makeTempDir();
  const wsARoot = makeTempDir();
  const wsBRoot = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  const wsA = store.createWorkspace({ name: 'A', kind: 'coding', rootPath: wsARoot });
  const wsB = store.createWorkspace({ name: 'B', kind: 'coding', rootPath: wsBRoot });
  t.after(() => {
    ac.abort();
    store.close();
    for (const d of [home, wsARoot, wsBRoot]) removeTempDir(d);
  });

  const fixedNow = new Date('2026-12-28T12:00:00.000Z');
  const assistant = new PersonalAssistantService({ store, signal: ac.signal, now: () => fixedNow });
  const tools = new AssistantToolController(() => assistant);
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id], permissionCap: 'standard', proactiveEnabled: true });

  // R03：撤销 A 后用同键在 B 创建不同条件守望必须抛 40901 且不泄露 A；暂停态等价重放工具返回 activeNow=false。
  const w1 = assistant.createWatch({
    kind: 'watch', title: 'A 旧守望', prompt: '旧指令', workspaceId: wsA.id, originTopicId: homeTopic.sessionId,
    rule: { scheduleType: 'daily', time: '09:00' }, idempotencyKey: 'shared-watch-key',
  }).watch;
  assistant.updateProfile({ authorizedWorkspaceIds: [wsB.id] });
  assert.throws(
    () => assistant.createWatch({
      kind: 'watch', title: 'B 新守望', prompt: '新指令', workspaceId: wsB.id, originTopicId: homeTopic.sessionId,
      rule: { scheduleType: 'daily', time: '09:00' }, idempotencyKey: 'shared-watch-key',
    }),
    err => err.code === 40901,
  );
  // 暂停态守望经工具等价重放，activeNow 必须为 false。
  const wPaused = assistant.createWatch({
    kind: 'watch', title: '暂停守望', prompt: '提示', workspaceId: wsB.id, originTopicId: homeTopic.sessionId,
    rule: { scheduleType: 'daily', time: '09:00' }, timezone: 'Asia/Shanghai',
    stopPolicy: 'manual', checkMode: 'lightweight_probe', notifyPolicy: 'always', catchUpPolicy: 'latest',
    enabled: false, idempotencyKey: 'paused-watch-key',
  }).watch;
  assert.equal(wPaused.enabled, false);
  const replayTool = tools.manageWatch(
    { sessionId: homeTopic.sessionId, turnId: 'r03-turn', workspaceId: wsB.id },
    {
      action: 'create', kind: 'watch', title: '暂停守望', prompt: '提示', workspaceId: wsB.id,
      rule: { scheduleType: 'daily', time: '09:00' }, timezone: 'Asia/Shanghai',
      stopPolicy: 'manual', checkMode: 'lightweight_probe', notifyPolicy: 'always', catchUpPolicy: 'latest',
      idempotencyKey: 'paused-watch-key',
    },
  );
  assert.equal(replayTool.duplicate, true);
  assert.equal(replayTool.activeNow, false);
  assert.ok(w1.id);

  // R04：空载荷改 summary 必须报 40901；等价重放返回重复；无指纹老行同样兼容冲突检查。
  const dA = assistant.createDraft({
    topicId: homeTopic.sessionId, workspaceId: wsB.id, draftKind: 'project_task',
    title: '同名任务', summary: '执行 A', payload: {}, idempotencyKey: 'r04-sum-key',
  });
  assert.equal(dA.duplicate, false);
  const dAEq = assistant.createDraft({
    topicId: homeTopic.sessionId, workspaceId: wsB.id, draftKind: 'project_task',
    title: '同名任务', summary: '执行 A', payload: {}, idempotencyKey: 'r04-sum-key',
  });
  assert.equal(dAEq.duplicate, true);
  assert.throws(
    () => assistant.createDraft({
      topicId: homeTopic.sessionId, workspaceId: wsB.id, draftKind: 'project_task',
      title: '同名任务', summary: '执行 B', payload: {}, idempotencyKey: 'r04-sum-key',
    }),
    err => err.code === 40901,
  );
  // 模拟旧行无 request_fingerprint。
  store.run('UPDATE assistant_action_drafts SET request_fingerprint=NULL WHERE id=?', dA.draft.id);
  assert.throws(
    () => assistant.createDraft({
      topicId: homeTopic.sessionId, workspaceId: wsB.id, draftKind: 'project_task',
      title: '同名任务', summary: '执行 C', payload: {}, idempotencyKey: 'r04-sum-key',
    }),
    err => err.code === 40901,
  );
  assert.equal(assistant.createDraft({
    topicId: homeTopic.sessionId, workspaceId: wsB.id, draftKind: 'project_task',
    title: '同名任务', summary: '执行 A', payload: {}, idempotencyKey: 'r04-sum-key',
  }).duplicate, true);

  // R05：autoStart 省略 / true 排队执行；autoStart=false 仅创建 todo 任务卡（0 run / 0 outbox）。
  const rDefault = assistant.createProjectTaskDirect({
    workspaceId: wsB.id, topicId: homeTopic.sessionId, title: '默认启动', description: 'd', idempotencyKey: 'r05-def',
  });
  assert.ok(rDefault.runId && rDefault.outboxId);
  const rTrue = assistant.createProjectTaskDirect({
    workspaceId: wsB.id, topicId: homeTopic.sessionId, title: '显式启动', description: 'd', autoStart: true, idempotencyKey: 'r05-true',
  });
  assert.ok(rTrue.runId && rTrue.outboxId);
  const rFalse = assistant.createProjectTaskDirect({
    workspaceId: wsB.id, topicId: homeTopic.sessionId, title: '仅创建待办', description: 'd', autoStart: false, idempotencyKey: 'r05-false',
  });
  assert.equal(rFalse.runId, undefined);
  assert.equal(rFalse.outboxId, undefined);
  const todoRow = store.get('SELECT status, active_run_id AS activeRunId FROM project_tasks WHERE id=?', rFalse.taskId);
  assert.equal(todoRow.status, 'todo');
  assert.equal(todoRow.activeRunId, null);
  assert.equal(store.get('SELECT COUNT(*) AS n FROM execution_runs WHERE task_id=?', rFalse.taskId).n, 0);
  // 同键改 autoStart=true 必须报冲突。
  assert.throws(
    () => assistant.createProjectTaskDirect({
      workspaceId: wsB.id, topicId: homeTopic.sessionId, title: '仅创建待办', description: 'd', autoStart: true, idempotencyKey: 'r05-false',
    }),
    err => err.code === 40901,
  );

  // R07：带正负时区偏移量 expires_at 归一 UTC 并按精确毫秒判定过期，重复刷新只递增 1 次 revision。
  const notExpired = assistant.createDraft({
    topicId: homeTopic.sessionId, workspaceId: wsB.id, draftKind: 'project_task',
    title: '未过期(-05:00)', summary: 's', idempotencyKey: 'r07-neg',
    expiresAt: '2026-12-28T08:00:00-05:00', // 实际 13:00Z > 12:00Z
  }).draft;
  assert.equal(notExpired.expiresAt, '2026-12-28T13:00:00.000Z');
  const alreadyExpired = assistant.createDraft({
    topicId: homeTopic.sessionId, workspaceId: wsB.id, draftKind: 'project_task',
    title: '已过期(+08:00)', summary: 's', idempotencyKey: 'r07-pos',
    expiresAt: '2026-12-28T19:00:00+08:00', // 实际 11:00Z < 12:00Z
  }).draft;
  assert.equal(alreadyExpired.expiresAt, '2026-12-28T11:00:00.000Z');
  // 模拟数据库直插带偏移的存量行（恰好到期 12:00Z 与未过期 13:00Z）。
  store.run('UPDATE assistant_action_drafts SET expires_at=? WHERE id=?', '2026-12-28T20:00:00+08:00', alreadyExpired.id);
  store.run('UPDATE assistant_action_drafts SET expires_at=? WHERE id=?', '2026-12-28T08:00:00-05:00', notExpired.id);

  const list1 = assistant.listDrafts(homeTopic.sessionId);
  const exp1 = list1.find(d => d.id === alreadyExpired.id);
  const keep1 = list1.find(d => d.id === notExpired.id);
  assert.equal(exp1.status, 'expired');
  assert.equal(exp1.revision, 2);
  assert.equal(keep1.status, 'pending');
  assert.equal(keep1.revision, 1);
  // 重复刷新不再次递增 revision。
  const list2 = assistant.listDrafts(homeTopic.sessionId);
  assert.equal(list2.find(d => d.id === alreadyExpired.id).revision, 2);

  // R10：未设置每日成本上限（null）时缺价调用仍标记 costIncomplete=true, costUsd=null；真实零成本才显示 0。
  assistant.updateProfile({ dailyCostBudgetUsd: null });
  assistant.repository.recordUsageTurn({ sessionId: homeTopic.sessionId, turnId: 'r10-zero', usage: { calls: 1, costUsd: 0 } }, fixedNow);
  let usage = assistant.getUsage(fixedNow);
  assert.equal(usage.costIncomplete, false);
  assert.equal(usage.costUsd, 0);
  assistant.repository.recordUsageTurn({ sessionId: homeTopic.sessionId, turnId: 'r10-missing', usage: { calls: 1, costUsd: null } }, fixedNow);
  usage = assistant.getUsage(fixedNow);
  assert.equal(usage.costIncomplete, true);
  assert.equal(usage.costUsd, null);
});

test('R06：全局关闭 proactiveEnabled 时 reschedule 不再空转 tickWatches，恢复后可重排触发', async t => {
  const home = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  t.after(() => {
    ac.abort();
    store.close();
    removeTempDir(home);
  });
  const fixedNow = new Date('2026-12-28T12:00:00.000Z');
  const assistant = new PersonalAssistantService({ store, signal: ac.signal, now: () => fixedNow });
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ proactiveEnabled: false, memoryUpkeepEnabled: false });
  const w = assistant.createWatch({
    kind: 'watch', title: '已到期守望', prompt: '提醒我', originTopicId: homeTopic.sessionId,
    rule: { scheduleType: 'interval', everyMinutes: 10 }, idempotencyKey: 'r06-w1',
  }).watch;
  store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', '2026-12-28T11:00:00.000Z', w.id);

  let ticks = 0;
  const origTick = assistant.tickWatches.bind(assistant);
  assistant.tickWatches = async () => {
    ticks += 1;
    return origTick();
  };
  assistant.reschedule();
  await new Promise(resolve => setTimeout(resolve, 260));
  assert.equal(ticks, 0, '全局关闭主动提醒期间不得空转进入 tickWatches');

  // 恢复开启后应能正常调度执行且不会重复通知。
  assistant.updateProfile({ proactiveEnabled: true });
  await new Promise(resolve => setTimeout(resolve, 180));
  assert.ok(ticks >= 1, '开启主动提醒后应立即重排并执行');
  const runs = store.all('SELECT id FROM execution_runs WHERE watch_id=?', w.id);
  assert.equal(runs.length, 1, '补偿触发仅生成 1 次运行与通知');
});

test('R08：createPrivatePreCutoverBackup 唯一随机命名且冲突时绝不删除或覆盖既有备份文件', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const { mkdirSync, readFileSync, writeFileSync, existsSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { createPrivatePreCutoverBackup } = await import('../src/storage/database-connection.ts');

  const home = makeTempDir();
  t.after(() => removeTempDir(home));
  const dbPath = join(home, 'creaone.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE sample(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO sample VALUES (1, \'ok\');');
  try {
    const fixedClock = () => new Date('2026-12-28T12:00:00.000Z');
    const b1 = createPrivatePreCutoverBackup(db, home, { now: fixedClock });
    const b2 = createPrivatePreCutoverBackup(db, home, { now: fixedClock });
    assert.notEqual(b1, b2, '同一毫秒连续备份必须生成不同唯一文件名');
    assert.ok(existsSync(b1) && existsSync(b2));

    // 预置同名既有备份，显式冲突时抛错且原文件完好保留。
    const backupsDir = join(home, 'backups');
    mkdirSync(backupsDir, { recursive: true });
    const collideName = 'pre-assistant-v2-fixed.sqlite';
    const collidePath = join(backupsDir, collideName);
    writeFileSync(collidePath, 'precious-existing-backup');
    assert.throws(
      () => createPrivatePreCutoverBackup(db, home, { fileName: collideName }),
      /已存在/,
    );
    assert.equal(existsSync(collidePath), true, '冲突失败绝不得删除已有备份文件');
    assert.equal(readFileSync(collidePath, 'utf8'), 'precious-existing-backup', '已有备份内容不得被改动');
  } finally {
    db.close();
  }
});

test('T01：助手待办 autoStart=false 重启后手动启动恢复助手语义（授权/权限/预算复核、独立工作树隔离与单次回流）', async t => {
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { TaskResultTracker } = await import('../src/runtime/activity-results.ts');
  const { execFileSync } = await import('node:child_process');
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');

  const home = makeTempDir();
  const repoDir = makeTempDir();
  const ac = new AbortController();
  let store = new Store(home);
  let assistant;
  t.after(async () => {
    ac.abort();
    await assistant?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(repoDir);
  });

  writeFileSync(join(repoDir, 'README.md'), 'hello\n');
  execFileSync('git', ['-C', repoDir, 'init', '-q']);
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, '-c', 'user.name=T', '-c', 'user.email=t@t.local', 'commit', '-qm', 'init']);

  const ws = store.createWorkspace({ name: 'T01Repo', kind: 'coding', rootPath: repoDir });
  assistant = new PersonalAssistantService({ store, signal: ac.signal });
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [ws.id], permissionCap: 'standard' });

  const created = assistant.createProjectTaskDirect({
    workspaceId: ws.id,
    topicId: homeTopic.sessionId,
    title: 'T01 待办手动启动',
    description: '在隔离工作树检查构建',
    autoStart: false,
    idempotencyKey: 't01-todo-1',
  });
  assert.equal(created.runId, undefined);
  assert.equal(created.outboxId, undefined);

  // 模拟进程重启：重新打开 SQLite 并重建服务实例。
  await assistant.close();
  store.close();
  store = new Store(home);
  const started = [];
  const active = new Set();
  const tracker = new TaskResultTracker();
  let pc;
  const agent = {
    isActive: id => active.has(id), activeTurnId: () => undefined, hasBackgroundTasks: () => false,
    abort: async id => { active.delete(id); return true; }, acceptsInstruction: () => false,
    start: (sessionId, input, _a, _b, _c, execution) => {
      const run = pc.repository.run(execution.executionRunId);
      started.push({ sessionId, input, run });
      active.add(sessionId);
      const turnId = `t01-turn-${started.length}`;
      pc.repository.bindRunTurn(execution.executionRunId, turnId, sessionId, null);
      return { turnId, ready: Promise.resolve() };
    },
  };
  const publish = (type, data) => {
    const signal = tracker.accept(type, data);
    if (type === 'turn_completed' || type === 'turn_error' || type === 'task_dispatched' || type === 'task_completed') {
      pc.observeEvent(type, data, { authoritative: true, taskResult: signal });
    }
  };
  const queues = new MessageQueues({
    store, agent, publish, hasPending: () => false, acceptsInstruction: () => false,
    isBusy: id => active.has(id), checkAvailable: () => {}, startWorkflow: async () => {},
    startDag: async () => {}, editDagPrompt: () => {}, cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: () => {},
  });
  assistant = new PersonalAssistantService({ store, signal: ac.signal });
  pc = new ProjectControlService({
    home, store, agent, queues, assistant,
    registry: { has: () => true, get: () => undefined, cachedInfo: () => undefined },
    publish, isBusy: id => active.has(id), signal: ac.signal,
  });

  // 启动前撤权：拒绝启动（40301）。
  const todoTask = pc.repository.task(created.taskId);
  assistant.updateProfile({ authorizedWorkspaceIds: [] });
  await assert.rejects(
    () => pc.assignTask(todoTask.id, {
      expectedRevision: todoTask.revision, requestId: 't01-start-revoked', assigneeKind: 'agent', assigneeId: 'creaone-native',
    }),
    err => err.code === 40301,
  );
  // 恢复授权后降级只读：拒绝启动（40301）。
  assistant.updateProfile({ authorizedWorkspaceIds: [ws.id], permissionCap: 'read_only' });
  await assert.rejects(
    () => pc.assignTask(todoTask.id, {
      expectedRevision: todoTask.revision, requestId: 't01-start-ro', assigneeKind: 'agent', assigneeId: 'creaone-native',
    }),
    err => err.code === 40301,
  );

  // 恢复标准权限并按 /project-tasks/:id/start 参数手动启动：必须走助手语义 + 独立工作树 + 重复请求幂等。
  assistant.updateProfile({ permissionCap: 'standard' });
  await pc.assignTask(todoTask.id, {
    expectedRevision: todoTask.revision, requestId: 't01-start-ok', assigneeKind: 'agent', assigneeId: 'creaone-native',
  });
  await pc.assignTask(todoTask.id, {
    expectedRevision: todoTask.revision, requestId: 't01-start-ok', assigneeKind: 'agent', assigneeId: 'creaone-native',
  });
  assert.equal(started.length, 1, '相同 requestId 重复手动启动必须幂等');
  const execRun = pc.repository.run(started[0].run.id);
  assert.equal(execRun.trigger, 'assistant');
  assert.equal(execRun.notifyState, 'pending');
  assert.equal(execRun.configSnapshot.originTopicId, homeTopic.sessionId);
  assert.ok(execRun.worktreePath, '正常 Git 仓库手动启动必须创建独立工作树');
  assert.notEqual(execRun.worktreePath, ws.rootPath);

  // 终态完成后结果回流到原发起话题，且只收到一次通知。
  store.append(execRun.sessionId, 'assistant', 'assistant_message', { content: 'T01 已在隔离工作树完成检查。' });
  active.delete(execRun.sessionId);
  publish('turn_completed', { sessionId: execRun.sessionId, turnId: execRun.turnId, finishReason: 'stop' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  await pc.deliverPending();
  await pc.deliverPending();
  const feedback = store.all(
    "SELECT payload_json FROM events WHERE session_id=? AND type='assistant_message'",
    homeTopic.sessionId,
  );
  assert.equal(feedback.length, 1, '发起话题必须且仅收到 1 次结果回流');
  assert.match(String(feedback[0].payload_json), /T01 已在隔离工作树完成检查/);

  // 普通项目任务对照：trigger 仍为 'task'，不受助手授权影响。
  assistant.updateProfile({ authorizedWorkspaceIds: [] });
  const normalTask = pc.repository.createProjectTask('t01-normal-task', {
    workspaceId: ws.id, title: '普通项目任务对照', description: 'ordinary',
  });
  await pc.assignTask(normalTask.id, {
    expectedRevision: normalTask.revision, requestId: 't01-normal-start', assigneeKind: 'agent', assigneeId: 'creaone-native',
  });
  assert.equal(started.length, 2);
  assert.equal(started[1].run.trigger, 'task');
  assert.equal(started[1].run.notifyState, 'silent');
});

test('T02：主仓库移动导致 Git 工作树失联时（根目录与子目录、新建与补绑），严格探测必须阻断派发', async t => {
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { execFileSync } = await import('node:child_process');
  const { mkdirSync, renameSync, writeFileSync, readdirSync } = await import('node:fs');
  const { join } = await import('node:path');

  const home = makeTempDir();
  const base = makeTempDir();
  const mainRepo = join(base, 'main');
  const detachedWt = join(base, 'detached-wt');
  const detachedSub = join(detachedWt, 'packages/app');
  const plainDir = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  t.after(() => {
    ac.abort();
    store.close();
    for (const d of [home, base, plainDir]) removeTempDir(d);
  });

  mkdirSync(mainRepo, { recursive: true });
  writeFileSync(join(mainRepo, 'index.ts'), 'export const a = 1;\n');
  execFileSync('git', ['-C', mainRepo, 'init', '-q']);
  execFileSync('git', ['-C', mainRepo, 'add', '.']);
  execFileSync('git', ['-C', mainRepo, '-c', 'user.name=T', '-c', 'user.email=t@t.local', 'commit', '-qm', 'init']);
  execFileSync('git', ['-C', mainRepo, 'worktree', 'add', '--detach', detachedWt]);
  mkdirSync(detachedSub, { recursive: true });
  writeFileSync(join(detachedSub, 'keep.txt'), 'ok');
  // 移动主仓库，使 detachedWt/.git 指向的管理目录失联。
  renameSync(mainRepo, join(base, 'main-moved'));
  writeFileSync(join(plainDir, 'notes.txt'), 'plain');

  const wsWtRoot = store.createWorkspace({ name: 'DetachedWtRoot', kind: 'coding', rootPath: detachedWt });
  const wsWtSub = store.createWorkspace({ name: 'DetachedWtSub', kind: 'coding', rootPath: detachedSub });
  const wsPlain = store.createWorkspace({ name: 'Plain', kind: 'coding', rootPath: plainDir });

  const started = [];
  let pc;
  const agent = {
    isActive: () => false, activeTurnId: () => undefined, hasBackgroundTasks: () => false,
    abort: async () => true, acceptsInstruction: () => false,
    start: (sessionId, input, _a, _b, _c, execution) => {
      started.push({ sessionId, input, runId: execution.executionRunId });
      return { turnId: `t02-${started.length}`, ready: Promise.resolve() };
    },
  };
  const queues = new MessageQueues({
    store, agent, publish() {}, hasPending: () => false, acceptsInstruction: () => false,
    isBusy: () => false, checkAvailable: () => {}, startWorkflow: async () => {},
    startDag: async () => {}, editDagPrompt: () => {}, cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: () => {},
  });
  const assistant = new PersonalAssistantService({ store, signal: ac.signal });
  pc = new ProjectControlService({
    home, store, agent, queues, assistant,
    registry: { has: () => true, get: () => undefined, cachedInfo: () => undefined },
    publish() {}, isBusy: () => false, signal: ac.signal,
  });
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [wsWtRoot.id, wsWtSub.id, wsPlain.id], permissionCap: 'standard' });

  const cases = [
    [wsWtRoot.id, 'root-new', false],
    [wsWtRoot.id, 'root-rebind', true],
    [wsWtSub.id, 'sub-new', false],
    [wsWtSub.id, 'sub-rebind', true],
  ];
  const results = [];
  for (const [wsId, key, prebind] of cases) {
    const res = assistant.createProjectTaskDirect({
      workspaceId: wsId, topicId: homeTopic.sessionId, title: `T02-${key}`, description: '执行', idempotencyKey: `t02-${key}`,
    });
    if (prebind) {
      const s = store.createSession({ workspaceId: wsId, title: `pre-${key}`, harnessId: 'creaone-native', permissionMode: 'standard' });
      pc.repository.bindRunSession(res.runId, s.id, res.taskId);
    }
    await pc.deliverPending();
    results.push(res);
  }
  assert.equal(started.length, 0, '失联工作树根目录与子目录严禁启动引擎');
  for (const res of results) {
    const r = pc.repository.run(res.runId);
    const task = pc.repository.task(res.taskId);
    assert.equal(r.status, 'failed');
    assert.equal(task.status, 'failed');
    assert.equal(task.activeRunId, null);
    assert.match(r.reason, /失联的 Git 工作树/);
  }
  assert.deepEqual(readdirSync(detachedSub), ['keep.txt']);

  // 普通非 Git 目录对照仍正常执行。
  assistant.createProjectTaskDirect({
    workspaceId: wsPlain.id, topicId: homeTopic.sessionId, title: 'T02-plain', description: 'ok', idempotencyKey: 't02-plain',
  });
  await pc.deliverPending();
  assert.equal(started.length, 1);
  assert.match(started[0].input.content, /非 Git 目录/);
});

test('T03：待确认草案分离界面提示与任务执行正文（仅标题/纯空格/明确描述/手工摘要型/只读恢复/补授权）', async t => {
  const home = makeTempDir();
  const wsARoot = makeTempDir();
  const wsBRoot = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  const wsA = store.createWorkspace({ name: 'Alpha', kind: 'coding', rootPath: wsARoot });
  const wsB = store.createWorkspace({ name: 'Beta', kind: 'coding', rootPath: wsBRoot });
  t.after(() => {
    ac.abort();
    store.close();
    for (const d of [home, wsARoot, wsBRoot]) removeTempDir(d);
  });

  const assistant = new PersonalAssistantService({ store, signal: ac.signal });
  const tools = new AssistantToolController(() => assistant);
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id], permissionCap: 'standard' });

  // 1. 仅传标题（无描述）
  const d1 = tools.requestProjectTask({ sessionId: homeTopic.sessionId, turnId: 't03-1' }, { title: '检查项目中的构建错误' });
  assert.equal(d1.status, 'awaiting_confirmation');
  assert.match(d1.draft.summary, /请选择要执行的目标已授权项目/);
  assert.equal(d1.draft.payload.description, '检查项目中的构建错误');
  const c1 = assistant.confirmDraft(d1.draft.id, { expectedRevision: d1.draft.revision, workspaceId: wsA.id });
  assert.equal(store.get('SELECT description FROM project_tasks WHERE id=?', c1.taskId).description, '检查项目中的构建错误');
  const outbox1 = store.get('SELECT payload_json FROM execution_outbox WHERE id=?', c1.outboxId);
  assert.equal(JSON.parse(outbox1.payload_json).prompt, '检查项目中的构建错误');

  // 2. 纯空格描述
  const d2 = tools.requestProjectTask({ sessionId: homeTopic.sessionId, turnId: 't03-2' }, { title: '清理无用依赖', description: '   ' });
  const c2 = assistant.confirmDraft(d2.draft.id, { expectedRevision: d2.draft.revision, workspaceId: wsB.id });
  assert.equal(store.get('SELECT description FROM project_tasks WHERE id=?', c2.taskId).description, '清理无用依赖');

  // 3. 明确描述
  const d3 = tools.requestProjectTask({ sessionId: homeTopic.sessionId, turnId: 't03-3' }, { title: '修复测试', description: '定位并修复 auth.spec.ts 超时' });
  const c3 = assistant.confirmDraft(d3.draft.id, { expectedRevision: d3.draft.revision, workspaceId: wsA.id });
  assert.equal(store.get('SELECT description FROM project_tasks WHERE id=?', c3.taskId).description, '定位并修复 auth.spec.ts 超时');

  // 4. 手工空载荷摘要型草案（保留 R04 兼容语义）
  const d4 = assistant.createDraft({
    topicId: homeTopic.sessionId, workspaceId: wsA.id, draftKind: 'project_task',
    title: '手工任务', summary: '执行手工摘要指令', payload: {}, idempotencyKey: 't03-manual',
  }).draft;
  const c4 = assistant.confirmDraft(d4.id, { expectedRevision: d4.revision, workspaceId: wsA.id });
  assert.equal(store.get('SELECT description FROM project_tasks WHERE id=?', c4.taskId).description, '执行手工摘要指令');

  // 5. 只读恢复后确认
  assistant.updateProfile({ permissionCap: 'read_only' });
  const d5 = tools.requestProjectTask({ sessionId: homeTopic.sessionId, turnId: 't03-5' }, { title: '生成周报摘要', workspaceId: wsA.id });
  assert.match(d5.draft.summary, /只读保护/);
  assistant.updateProfile({ permissionCap: 'standard' });
  const c5 = assistant.confirmDraft(d5.draft.id, { expectedRevision: d5.draft.revision, workspaceId: wsA.id });
  assert.equal(store.get('SELECT description FROM project_tasks WHERE id=?', c5.taskId).description, '生成周报摘要');

  // 6. 未授权项目补授权后确认
  const unauthRoot = makeTempDir();
  t.after(() => removeTempDir(unauthRoot));
  const wsC = store.createWorkspace({ name: 'Gamma', kind: 'coding', rootPath: unauthRoot });
  const d6 = tools.requestProjectTask({ sessionId: homeTopic.sessionId, turnId: 't03-6' }, { title: '补授权检查', workspaceId: wsC.id });
  assert.match(d6.draft.summary, /未获授权/);
  assistant.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id, wsC.id] });
  const c6 = assistant.confirmDraft(d6.draft.id, { expectedRevision: d6.draft.revision, workspaceId: wsC.id });
  assert.equal(store.get('SELECT description FROM project_tasks WHERE id=?', c6.taskId).description, '补授权检查');
});

test('T04：异步探测期间撤权/取消（含已绑忙碌会话）不留孤立工作树与队列项，且不覆盖 cancelled 终态', async t => {
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { detectGitRepoStrictAsync } = await import('../src/storage/git-checkpoints.ts');
  const { execFileSync } = await import('node:child_process');
  const { writeFileSync, existsSync } = await import('node:fs');
  const { join } = await import('node:path');

  const home = makeTempDir();
  const repoDir = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  t.after(() => {
    ac.abort();
    store.close();
    removeTempDir(home);
    removeTempDir(repoDir);
  });

  writeFileSync(join(repoDir, 'a.txt'), 'hi\n');
  execFileSync('git', ['-C', repoDir, 'init', '-q']);
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, '-c', 'user.name=T', '-c', 'user.email=t@t.local', 'commit', '-qm', 'init']);

  const ws = store.createWorkspace({ name: 'T04Repo', kind: 'coding', rootPath: repoDir });
  let probeStartedResolve;
  let releaseProbe;
  const probeStarted = new Promise(resolve => { probeStartedResolve = resolve; });
  const probeGate = new Promise(resolve => { releaseProbe = resolve; });
  let pauseProbe = false;

  const busySessions = new Set();
  let pc;
  const agent = {
    isActive: id => busySessions.has(id), activeTurnId: () => undefined, hasBackgroundTasks: () => false,
    abort: async () => true, acceptsInstruction: () => false,
    start: () => { throw new Error('撤权取消后不应启动引擎'); },
  };
  const queues = new MessageQueues({
    store, agent, publish() {}, hasPending: () => false, acceptsInstruction: () => false,
    isBusy: id => busySessions.has(id), checkAvailable: () => {}, startWorkflow: async () => {},
    startDag: async () => {}, editDagPrompt: () => {}, cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: () => {},
  });
  const assistant = new PersonalAssistantService({
    store, signal: ac.signal,
    onWorkspaceRevoked: (_ids, info) => {
      for (const item of info?.cancelledRuns ?? []) {
        if (item.sessionId) queues.removeExecutionRun(item.sessionId, item.runId, item.queueItemId);
      }
    },
  });
  pc = new ProjectControlService({
    home, store, agent, queues, assistant,
    registry: { has: () => true, get: () => undefined, cachedInfo: () => undefined },
    publish() {}, isBusy: id => busySessions.has(id), signal: ac.signal,
    detectGitRepoStrict: async (root, signal) => {
      if (pauseProbe) {
        pauseProbe = false;
        probeStartedResolve();
        await probeGate;
      }
      return detectGitRepoStrictAsync(root, signal);
    },
  });
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [ws.id], permissionCap: 'standard' });

  const busySession = store.createSession({ workspaceId: ws.id, title: '忙碌会话', harnessId: 'creaone-native', permissionMode: 'standard' });
  busySessions.add(busySession.id);
  const created = assistant.createProjectTaskDirect({
    workspaceId: ws.id, topicId: homeTopic.sessionId, title: 'T04 撤权竞态', description: 'test', idempotencyKey: 't04-1',
  });
  pc.repository.bindRunSession(created.runId, busySession.id, created.taskId);

  // 暂停在异步探测阶段，期间撤销项目授权。
  pauseProbe = true;
  const deliverPromise = pc.deliverPending();
  await probeStarted;
  assistant.updateProfile({ authorizedWorkspaceIds: [] });
  assert.equal(pc.repository.run(created.runId).status, 'cancelled');
  assert.equal(pc.repository.outbox(created.outboxId).state, 'cancelled');
  releaseProbe();
  await deliverPromise;

  assert.equal(pc.repository.run(created.runId).status, 'cancelled');
  assert.equal(pc.repository.task(created.taskId).status, 'cancelled');
  assert.equal(pc.repository.outbox(created.outboxId).state, 'cancelled');
  assert.equal(queues.get(busySession.id).items.length, 0, '撤权取消后不得留下任何迟到队列项');
  assert.equal(pc.repository.run(created.runId).worktreePath, null, '撤权取消后不得绑定工作树');

  // 仓储条件写直接测试：bindRunSession 与 finishOutbox 拒绝已取消运行。
  assert.throws(
    () => pc.repository.bindRunSession(created.runId, busySession.id, created.taskId),
    err => err.code === 40901,
  );
  assert.throws(
    () => pc.repository.finishOutbox({
      type: 'finishOutbox', id: created.outboxId, state: 'dispatched', receipt: { mode: 'queued' },
    }),
    err => err.code === 40901,
  );
  assert.equal(existsSync(join(home, 'worktrees')), false, '取消后不应在磁盘遗留孤立工作树目录');
});

test('T06：兼容 64880c9 旧版 v1 非空指纹并安全升级为 v2，篡改或无法还原的旧记录仍报 40901', async t => {
  const { computeAssistantDraftFingerprintV1 } = await import('../src/storage/personal-assistant-repository.ts');
  const home = makeTempDir();
  const wsRoot = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  const ws = store.createWorkspace({ name: 'T06', kind: 'coding', rootPath: wsRoot });
  t.after(() => {
    ac.abort();
    store.close();
    removeTempDir(home);
    removeTempDir(wsRoot);
  });
  const assistant = new PersonalAssistantService({ store, signal: ac.signal });
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [ws.id], permissionCap: 'standard' });

  // 1. 模拟 64880c9 写入的 v1 非空指纹待确认草案。
  const draft = assistant.createDraft({
    topicId: homeTopic.sessionId, workspaceId: ws.id, draftKind: 'project_task',
    title: '旧版草案', summary: '执行旧摘要', payload: { description: '旧描述' }, idempotencyKey: 't06-v1-draft',
  }).draft;
  const v1DraftFp = computeAssistantDraftFingerprintV1({
    topicId: draft.topicId, draftKind: draft.draftKind, workspaceId: draft.workspaceId,
    title: draft.title, payload: draft.payload, directExecute: false,
  });
  store.run('UPDATE assistant_action_drafts SET request_fingerprint=? WHERE id=?', v1DraftFp, draft.id);

  // 等价重放应返回原 ID 并自动升级为 v2: 指纹。
  const replayedDraft = assistant.createDraft({
    topicId: homeTopic.sessionId, workspaceId: ws.id, draftKind: 'project_task',
    title: '旧版草案', summary: '执行旧摘要', payload: { description: '旧描述' }, idempotencyKey: 't06-v1-draft',
  });
  assert.equal(replayedDraft.duplicate, true);
  assert.equal(replayedDraft.draft.id, draft.id);
  const upgradedFp = store.get('SELECT request_fingerprint AS fp FROM assistant_action_drafts WHERE id=?', draft.id).fp;
  assert.ok(String(upgradedFp).startsWith('v2:'));

  // 2. 模拟 64880c9 写入的 v1 非空指纹直连任务记录，改摘要报 40901，等价重放返回原任务并升级。
  const direct = assistant.createProjectTaskDirect({
    workspaceId: ws.id, topicId: homeTopic.sessionId, title: '旧版直连', description: '旧正文', idempotencyKey: 't06-v1-direct',
  });
  const storedDirect = assistant.repository.getDraft(direct.draft.id);
  const v1DirectFp = computeAssistantDraftFingerprintV1({
    topicId: storedDirect.topicId, draftKind: 'project_task', workspaceId: storedDirect.workspaceId,
    title: storedDirect.title, payload: storedDirect.payload, directExecute: true,
  });
  store.run('UPDATE assistant_action_drafts SET request_fingerprint=? WHERE id=?', v1DirectFp, direct.draft.id);
  assert.throws(
    () => assistant.createProjectTaskDirect({
      workspaceId: ws.id, topicId: homeTopic.sessionId, title: '旧版直连', description: '改过正文', idempotencyKey: 't06-v1-direct',
    }),
    err => err.code === 40901,
  );
  const replayedDirect = assistant.createProjectTaskDirect({
    workspaceId: ws.id, topicId: homeTopic.sessionId, title: '旧版直连', description: '旧正文', idempotencyKey: 't06-v1-direct',
  });
  assert.equal(replayedDirect.duplicate, true);
  assert.equal(replayedDirect.taskId, direct.taskId);

  // 3. 模拟确认后被覆盖参数的旧记录（当前记录无法还原旧 v1 指纹）必须拒绝放行。
  const tampered = assistant.createDraft({
    topicId: homeTopic.sessionId, workspaceId: ws.id, draftKind: 'project_task',
    title: '覆盖参数旧记录', summary: 's', payload: { description: 'orig' }, idempotencyKey: 't06-v1-tampered',
  }).draft;
  store.run(
    'UPDATE assistant_action_drafts SET request_fingerprint=? WHERE id=?',
    computeAssistantDraftFingerprintV1({
      topicId: tampered.topicId, draftKind: 'project_task', workspaceId: null,
      title: tampered.title, payload: { description: 'before-override' }, directExecute: false,
    }),
    tampered.id,
  );
  assert.throws(
    () => assistant.createDraft({
      topicId: homeTopic.sessionId, workspaceId: ws.id, draftKind: 'project_task',
      title: '覆盖参数旧记录', summary: 's', payload: { description: 'orig' }, idempotencyKey: 't06-v1-tampered',
    }),
    err => err.code === 40901,
  );
});

test('T07：file_mtime / git_head / git_tag 守望建立基线及重启后等价重放返回原 ID，改条件仍报 40901', async t => {
  const { execFileSync } = await import('node:child_process');
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');

  const home = makeTempDir();
  const repoDir = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  t.after(() => {
    ac.abort();
    store.close();
    removeTempDir(home);
    removeTempDir(repoDir);
  });

  writeFileSync(join(repoDir, 'watch.txt'), 'v1');
  execFileSync('git', ['-C', repoDir, 'init', '-q']);
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, '-c', 'user.name=T', '-c', 'user.email=t@t.local', 'commit', '-qm', 'init']);
  execFileSync('git', ['-C', repoDir, 'tag', 'v1.0.0']);

  const ws = store.createWorkspace({ name: 'T07Repo', kind: 'coding', rootPath: repoDir });
  let fixedNow = new Date('2026-12-28T12:00:00.000Z');
  const assistant = new PersonalAssistantService({ store, signal: ac.signal, now: () => fixedNow });
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [ws.id], proactiveEnabled: true });

  const defs = [
    { key: 't07-mtime', title: '文件时间守望', watchCondition: { probeType: 'file_mtime', path: 'watch.txt' } },
    { key: 't07-head', title: 'HEAD守望', watchCondition: { probeType: 'git_head', ref: 'HEAD' } },
    { key: 't07-tag', title: 'Tag守望', watchCondition: { probeType: 'git_tag' } },
  ];
  const created = [];
  for (const def of defs) {
    const w = assistant.createWatch({
      kind: 'watch', title: def.title, prompt: '检查变更', workspaceId: ws.id, originTopicId: homeTopic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, watchCondition: def.watchCondition,
      idempotencyKey: def.key,
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', '2026-12-28T11:59:00.000Z', w.id);
    created.push({ def, watch: w });
  }
  const tickRes = await assistant.tickWatches();
  assert.equal(tickRes.checked, 3);
  assert.equal(tickRes.triggered, 0);

  // 基线写入后用原创建参数重放必须返回原 ID，修改目标条件仍报 40901。
  for (const { def, watch } of created) {
    const replay = assistant.createWatch({
      kind: 'watch', title: def.title, prompt: '检查变更', workspaceId: ws.id, originTopicId: homeTopic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, watchCondition: def.watchCondition,
      idempotencyKey: def.key,
    });
    assert.equal(replay.duplicate, true);
    assert.equal(replay.watch.id, watch.id);
    assert.throws(
      () => assistant.createWatch({
        kind: 'watch', title: def.title + '改', prompt: '检查变更', workspaceId: ws.id, originTopicId: homeTopic.sessionId,
        rule: { scheduleType: 'interval', everyMinutes: 10 }, watchCondition: def.watchCondition,
        idempotencyKey: def.key,
      }),
      err => err.code === 40901,
    );
  }
  void fixedNow;
});

test('T08：通知事务提交后广播抛错不得回退 outbox 或重复投递，retryNotification 守卫已终态记录', async t => {
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const home = makeTempDir();
  const wsRoot = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  const ws = store.createWorkspace({ name: 'T08', kind: 'coding', rootPath: wsRoot });
  t.after(() => {
    ac.abort();
    store.close();
    removeTempDir(home);
    removeTempDir(wsRoot);
  });

  let publishCalls = 0;
  const assistant = new PersonalAssistantService({ store, signal: ac.signal });
  const queues = new MessageQueues({
    store, agent: { isActive: () => false }, publish() {}, hasPending: () => false, acceptsInstruction: () => false,
    isBusy: () => false, checkAvailable: () => {}, startWorkflow: async () => {},
    startDag: async () => {}, editDagPrompt: () => {}, cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: () => {},
  });
  const pc = new ProjectControlService({
    home, store, queues, assistant,
    agent: { isActive: () => false, activeTurnId: () => undefined, hasBackgroundTasks: () => false, abort: async () => true, acceptsInstruction: () => false, start: () => { throw new Error('不应启动'); } },
    registry: { has: () => true, get: () => undefined, cachedInfo: () => undefined },
    publish: (type) => {
      if (type === 'assistant_message') {
        publishCalls += 1;
        if (publishCalls === 1) throw new Error('模拟 SSE 广播异常');
      }
    },
    isBusy: () => false, signal: ac.signal,
  });
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [ws.id], proactiveEnabled: true });
  const w = assistant.createWatch({
    kind: 'watch', title: 'T08守望', prompt: 'p', workspaceId: ws.id, originTopicId: homeTopic.sessionId,
    rule: { scheduleType: 'interval', everyMinutes: 10 }, idempotencyKey: 't08-w',
  }).watch;
  const trig = assistant.repository.triggerWatchAtomic(w.id, { occurrenceKey: 't08-occ', summary: '提交成功摘要' });

  await pc.deliverPending();
  assert.equal(publishCalls, 1);
  assert.equal(pc.repository.outbox(trig.outboxId).state, 'dispatched', '广播异常不得把已提交 outbox 回退为 retry_wait');
  assert.equal(pc.repository.run(trig.runId).notifyState, 'notified');
  assert.equal(store.all("SELECT id FROM events WHERE session_id=? AND type='assistant_message'", homeTopic.sessionId).length, 1);

  // 再次扫描不得重新广播。
  await pc.deliverPending();
  assert.equal(publishCalls, 1);

  // 直接调用 retryNotification 不得回退已 dispatched 通知。
  const afterRetry = pc.repository.retryNotification(trig.outboxId, 'bad', new Date().toISOString());
  assert.equal(afterRetry.state, 'dispatched');
});

test('F01：助手任务转派保留 assistant 来源、隔离工作树与原话题单次回流，且支持转派前撤权拦截与普通任务对照', async t => {
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { TaskResultTracker } = await import('../src/runtime/activity-results.ts');
  const { execFileSync } = await import('node:child_process');
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');

  const home = makeTempDir();
  const repoDir = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  t.after(() => {
    ac.abort();
    store.close();
    removeTempDir(home);
    removeTempDir(repoDir);
  });

  writeFileSync(join(repoDir, 'README.md'), 'init\n');
  execFileSync('git', ['-C', repoDir, 'init', '-q']);
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, '-c', 'user.name=T', '-c', 'user.email=t@t.local', 'commit', '-qm', 'init']);

  const ws = store.createWorkspace({ name: 'F01Repo', kind: 'coding', rootPath: repoDir });
  const started = [];
  const active = new Set();
  const tracker = new TaskResultTracker();
  let pc;
  const agent = {
    isActive: id => active.has(id), activeTurnId: () => undefined, hasBackgroundTasks: () => false,
    abort: async id => { active.delete(id); return true; }, acceptsInstruction: () => false,
    start: (sessionId, input, _a, _b, _c, execution) => {
      const run = pc.repository.run(execution.executionRunId);
      started.push({ sessionId, input, run });
      active.add(sessionId);
      const turnId = `f01-turn-${started.length}`;
      pc.repository.bindRunTurn(execution.executionRunId, turnId, sessionId, null);
      return { turnId, ready: Promise.resolve() };
    },
  };
  const publish = (type, data) => {
    const signal = tracker.accept(type, data);
    if (type === 'turn_completed' || type === 'turn_error' || type === 'task_dispatched' || type === 'task_completed') {
      pc.observeEvent(type, data, { authoritative: true, taskResult: signal });
    }
  };
  const queues = new MessageQueues({
    store, agent, publish, hasPending: () => false, acceptsInstruction: () => false,
    isBusy: id => active.has(id), checkAvailable: () => {}, startWorkflow: async () => {},
    startDag: async () => {}, editDagPrompt: () => {}, cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: () => {},
  });
  const assistant = new PersonalAssistantService({ store, signal: ac.signal });
  pc = new ProjectControlService({
    home, store, agent, queues, assistant,
    registry: { has: () => true, get: () => undefined, cachedInfo: () => undefined },
    publish, isBusy: id => active.has(id), signal: ac.signal,
  });
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [ws.id], permissionCap: 'standard' });

  const busySession = store.createSession({ workspaceId: ws.id, title: '执行会话', harnessId: 'creaone-native', permissionMode: 'standard' });
  active.add(busySession.id);
  const created = assistant.createProjectTaskDirect({
    workspaceId: ws.id, topicId: homeTopic.sessionId, title: 'F01 转派测试',
    description: '在工作树中完成任务', autoStart: false, idempotencyKey: 'f01-todo-1',
  });
  const todoTask = pc.repository.task(created.taskId);
  await pc.assignTask(todoTask.id, {
    expectedRevision: todoTask.revision, requestId: 'f01-start-1',
    assigneeKind: 'agent', assigneeId: 'creaone-native', linkedSessionId: busySession.id,
  });
  assert.equal(queues.get(busySession.id).items.length, 1);

  // 转派前预算上限拦截：必须在 beginReassign 之前拒绝，原排队项完好保留。
  const queuedTask = pc.repository.task(created.taskId);
  assistant.updateProfile({ dailyCallBudget: 1, budgetExceededAction: 'block_new' });
  assistant.repository.recordUsageTurn({ sessionId: homeTopic.sessionId, turnId: 'f01-budget-1', usage: { calls: 1 } });
  await assert.rejects(
    () => pc.reassignTask(queuedTask.id, {
      expectedRevision: queuedTask.revision, requestId: 'f01-reassign-budget',
      assigneeKind: 'agent', assigneeId: 'creaone-native',
    }),
    err => err.code === 42901,
  );
  assert.equal(queues.get(busySession.id).items.length, 1);

  // 恢复预算并解除忙碌，转派到独立新执行。
  assistant.updateProfile({ dailyCallBudget: null });
  active.delete(busySession.id);
  await pc.reassignTask(queuedTask.id, {
    expectedRevision: queuedTask.revision, requestId: 'f01-reassign-ok',
    assigneeKind: 'agent', assigneeId: 'creaone-native',
  });
  assert.equal(queues.get(busySession.id).items.length, 0, '旧队列项必须被移除');
  assert.equal(started.length, 1, '转派后新运行应启动一次');
  const newRun = pc.repository.run(started[0].run.id);
  assert.equal(newRun.trigger, 'assistant', '转派后必须保留 assistant 来源');
  assert.equal(newRun.notifyState, 'pending', '转派后必须保留回流通知状态');
  assert.equal(newRun.configSnapshot.originTopicId, homeTopic.sessionId, '转派后必须保留原发起话题');
  assert.ok(newRun.worktreePath, '转派后必须在隔离工作树中执行');
  assert.notEqual(newRun.worktreePath, ws.rootPath);

  // 完成新运行，结果只回流到原发起话题一次。
  store.append(newRun.sessionId, 'assistant', 'assistant_message', { turnId: newRun.turnId, content: 'F01 转派后已完成' });
  active.delete(newRun.sessionId);
  publish('turn_completed', { sessionId: newRun.sessionId, turnId: newRun.turnId, finishReason: 'stop' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  await pc.deliverPending();
  const feedback = store.all("SELECT payload_json FROM events WHERE session_id=? AND type='assistant_message'", homeTopic.sessionId);
  assert.equal(feedback.length, 1);
  assert.match(String(feedback[0].payload_json), /F01 转派后已完成/);
});

test('F02/F08：回执丢失（已启动/已排队）保留工作树产物与队列项；启动前失败安全清理空工作树及分支', async t => {
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { execFileSync } = await import('node:child_process');
  const { existsSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');

  const home = makeTempDir();
  const repoDir = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  t.after(() => {
    ac.abort();
    store.close();
    removeTempDir(home);
    removeTempDir(repoDir);
  });

  writeFileSync(join(repoDir, 'README.md'), 'init\n');
  execFileSync('git', ['-C', repoDir, 'init', '-q']);
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, '-c', 'user.name=T', '-c', 'user.email=t@t.local', 'commit', '-qm', 'init']);

  const ws = store.createWorkspace({ name: 'F02Repo', kind: 'coding', rootPath: repoDir });
  let loseAckOnce = false;
  let throwBeforeStart = false;
  const active = new Set();
  let pc;
  const agent = {
    isActive: id => active.has(id), activeTurnId: () => undefined, hasBackgroundTasks: () => false,
    abort: async id => { active.delete(id); return true; }, acceptsInstruction: () => false,
    start: (sessionId, _input, _a, _b, _c, execution) => {
      if (throwBeforeStart) throw new Error('模拟启动前配置校验失败');
      const run = pc.repository.run(execution.executionRunId);
      // 在隔离工作树写入样本产物，模拟已产生副作用的运行。
      if (run.worktreePath) writeFileSync(join(run.worktreePath, 'sample-output.txt'), 'kept');
      active.add(sessionId);
      return { turnId: `f02-turn-${run.id}`, ready: Promise.resolve() };
    },
  };
  const queues = new MessageQueues({
    store, agent, publish() {}, hasPending: () => false, acceptsInstruction: () => false,
    isBusy: id => active.has(id), checkAvailable: () => {}, startWorkflow: async () => {},
    startDag: async () => {}, editDagPrompt: () => {}, cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: () => {},
  });
  const assistant = new PersonalAssistantService({ store, signal: ac.signal });
  pc = new ProjectControlService({
    home, store, agent, queues, assistant,
    registry: { has: () => true, get: () => undefined, cachedInfo: () => undefined },
    publish() {}, isBusy: id => active.has(id), signal: ac.signal,
  });
  const origWrite = pc.write.bind(pc);
  pc.write = async op => {
    const res = await origWrite(op);
    if (op.type === 'finishOutbox' && op.state === 'dispatched' && loseAckOnce) {
      loseAckOnce = false;
      throw new Error('模拟写入线程回执丢失');
    }
    return res;
  };
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [ws.id], permissionCap: 'standard' });

  // 场景 1（F02 已启动回执丢失）：工作树和 sample-output.txt 必须保留，outbox 为 dispatched，运行保持 running。
  const r1 = assistant.createProjectTaskDirect({
    workspaceId: ws.id, topicId: homeTopic.sessionId, title: 'F02-started', description: 'd', idempotencyKey: 'f02-started',
  });
  loseAckOnce = true;
  await pc.deliverPending();
  const run1 = pc.repository.run(r1.runId);
  assert.equal(pc.repository.outbox(r1.outboxId).state, 'dispatched');
  assert.equal(run1.status, 'running');
  assert.ok(run1.worktreePath && existsSync(join(run1.worktreePath, 'sample-output.txt')), '回执丢失绝不得删除已启动工作树与产物');

  // 场景 2（F02 已排队回执丢失）：队列项与工作树必须保留。
  const busySession = store.createSession({ workspaceId: ws.id, title: '忙会话', harnessId: 'creaone-native', permissionMode: 'standard' });
  active.add(busySession.id);
  const r2 = assistant.createProjectTaskDirect({
    workspaceId: ws.id, topicId: homeTopic.sessionId, title: 'F02-queued', description: 'd', idempotencyKey: 'f02-queued',
  });
  pc.repository.bindRunSession(r2.runId, busySession.id, r2.taskId);
  loseAckOnce = true;
  await pc.deliverPending();
  const run2 = pc.repository.run(r2.runId);
  assert.equal(pc.repository.outbox(r2.outboxId).state, 'dispatched');
  assert.equal(run2.status, 'queued');
  assert.equal(queues.get(busySession.id).items.length, 1, '回执丢失绝不得误删已提交队列项');
  assert.ok(run2.worktreePath && existsSync(run2.worktreePath), '回执丢失绝不得删除已排队工作树');

  // 场景 3（F08 启动前配置校验失败）：释放任务占用并清理空工作树及 creaone/wt/* 分支。
  throwBeforeStart = true;
  const r3 = assistant.createProjectTaskDirect({
    workspaceId: ws.id, topicId: homeTopic.sessionId, title: 'F08-pre-fail', description: 'd', idempotencyKey: 'f08-pre-fail',
  });
  let createdWtPath = null;
  const origBind = pc.repository.bindRunSession.bind(pc.repository);
  const origWrite2 = pc.write.bind(pc);
  pc.write = async op => {
    if (op.type === 'bindRunSession' && op.worktree?.worktreePath) createdWtPath = op.worktree.worktreePath;
    return origWrite2(op);
  };
  await pc.deliverPending();
  void origBind;
  const run3 = pc.repository.run(r3.runId);
  assert.equal(run3.status, 'failed');
  assert.equal(pc.repository.task(r3.taskId).status, 'failed');
  assert.equal(pc.repository.task(r3.taskId).activeRunId, null);
  assert.ok(createdWtPath, '启动前确实创建过隔离工作树');
  assert.equal(existsSync(createdWtPath), false, '启动前失败且无产物的工作树必须被清理');
  assert.equal(run3.worktreePath, null, '清理后 run.worktreePath 应置空');
});

test('F03/F04：兼容 e6deadd 无前缀指纹与默认键（零重复建单），旧待确认卡确认派发恢复任务标题', async t => {
  const { computeAssistantDraftFingerprintE6deadd } = await import('../src/storage/personal-assistant-repository.ts');
  const { createHash } = await import('node:crypto');
  const home = makeTempDir();
  const wsARoot = makeTempDir();
  const wsBRoot = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  const wsA = store.createWorkspace({ name: 'Alpha', kind: 'coding', rootPath: wsARoot });
  const wsB = store.createWorkspace({ name: 'Beta', kind: 'coding', rootPath: wsBRoot });
  t.after(() => {
    ac.abort();
    store.close();
    for (const d of [home, wsARoot, wsBRoot]) removeTempDir(d);
  });
  const assistant = new PersonalAssistantService({ store, signal: ac.signal });
  const tools = new AssistantToolController(() => assistant);
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id], permissionCap: 'standard' });

  // 1. F03：模拟 e6deadd 无前缀指纹的显式键草案与直连任务，重放均返回 duplicate=true 且升级为 v2:。
  const dE6 = assistant.createDraft({
    topicId: homeTopic.sessionId, workspaceId: wsA.id, draftKind: 'project_task',
    title: 'e6草案', summary: '摘要', payload: { description: '描述' }, idempotencyKey: 'f03-e6-draft',
  }).draft;
  const e6Fp = computeAssistantDraftFingerprintE6deadd({
    topicId: dE6.topicId, draftKind: 'project_task', workspaceId: dE6.workspaceId,
    title: dE6.title, summary: dE6.summary, payload: dE6.payload, directExecute: false,
  });
  store.run('UPDATE assistant_action_drafts SET request_fingerprint=? WHERE id=?', e6Fp, dE6.id);
  const replayE6Draft = assistant.createDraft({
    topicId: homeTopic.sessionId, workspaceId: wsA.id, draftKind: 'project_task',
    title: 'e6草案', summary: '摘要', payload: { description: '描述' }, idempotencyKey: 'f03-e6-draft',
  });
  assert.equal(replayE6Draft.duplicate, true);
  assert.equal(replayE6Draft.draft.id, dE6.id);
  assert.ok(String(store.get('SELECT request_fingerprint AS fp FROM assistant_action_drafts WHERE id=?', dE6.id).fp).startsWith('v2:'));

  // 2. F03：模拟 e6deadd 工具自动默认键（缺省描述传空串），当前工具同轮同参重放不得重复建单。
  const legacyKeyObj = {
    topicId: homeTopic.sessionId, workspaceId: wsA.id, title: '标题直连', description: '',
    harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
  };
  const legacyDigest = createHash('sha256').update(JSON.stringify(Object.fromEntries(Object.entries(legacyKeyObj).sort(([a], [b]) => a.localeCompare(b))))).digest('hex').slice(0, 24);
  const legacyKey = `proj:f03-turn:direct:${legacyDigest}`;
  const origE6Direct = assistant.createProjectTaskDirect({
    workspaceId: wsA.id, topicId: homeTopic.sessionId, title: '标题直连', description: '', idempotencyKey: legacyKey,
  });
  const e6DirectFp = computeAssistantDraftFingerprintE6deadd({
    topicId: homeTopic.sessionId, draftKind: 'project_task', workspaceId: wsA.id,
    title: '标题直连', summary: '标题直连', payload: { description: '', autoStart: true, directExecute: true }, directExecute: true,
  });
  store.run('UPDATE assistant_action_drafts SET request_fingerprint=? WHERE id=?', e6DirectFp, origE6Direct.draft.id);
  store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?', JSON.stringify({ description: '', autoStart: true, directExecute: true }), origE6Direct.draft.id);
  const replayedTool = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'f03-turn' },
    { title: '标题直连', workspaceId: wsA.id },
  );
  assert.equal(replayedTool.duplicate, true, 'e6deadd 旧默认键必须命中复用，绝不得重复建单');
  assert.equal(replayedTool.taskId, origE6Direct.taskId);

  // 3. F04：模拟 e6deadd 生成的三类旧待确认卡（空描述 + 已知 UI 提示摘要），确认后必须派发真实任务标题。
  const oldHints = [
    ['f04-pick', '请选择要执行的目标已授权项目（系统不会默认选第一个项目）', '检查构建错误'],
    ['f04-ro', '当前权限上限为只读保护，请调整权限后再确认执行', '生成周报摘要'],
    ['f04-auth', '目标项目未获授权，请先核对授权范围', '补授权后检查'],
  ];
  for (const [key, hint, title] of oldHints) {
    const oldDraft = assistant.createDraft({
      topicId: homeTopic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: hint, payload: { description: '' }, idempotencyKey: key,
    }).draft;
    const confirmed = assistant.confirmDraft(oldDraft.id, { expectedRevision: oldDraft.revision, workspaceId: wsB.id });
    assert.equal(store.get('SELECT description FROM project_tasks WHERE id=?', confirmed.taskId).description, title);
    const outbox = store.get('SELECT payload_json FROM execution_outbox WHERE id=?', confirmed.outboxId);
    assert.equal(JSON.parse(outbox.payload_json).prompt, title);
    const dupConfirm = assistant.confirmDraft(oldDraft.id, { expectedRevision: oldDraft.revision, workspaceId: wsB.id });
    assert.equal(dupConfirm.duplicate, true);
  }
});

test('F05：复用已有会话时失败/取消回流通知不得夹带上一轮回答，成功仅回流本轮回答', async t => {
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { TaskResultTracker } = await import('../src/runtime/activity-results.ts');

  const home = makeTempDir();
  const wsRoot = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  const ws = store.createWorkspace({ name: 'F05', kind: 'coding', rootPath: wsRoot });
  t.after(() => {
    ac.abort();
    store.close();
    removeTempDir(home);
    removeTempDir(wsRoot);
  });

  const active = new Set();
  const tracker = new TaskResultTracker();
  let pc;
  const agent = {
    isActive: id => active.has(id), activeTurnId: () => undefined, hasBackgroundTasks: () => false,
    abort: async id => { active.delete(id); return true; }, acceptsInstruction: () => false,
    start: (sessionId, _input, _a, _b, _c, execution) => {
      active.add(sessionId);
      const turnId = `f05-turn-${execution.executionRunId}`;
      pc.repository.bindRunTurn(execution.executionRunId, turnId, sessionId, null);
      return { turnId, ready: Promise.resolve() };
    },
  };
  const publish = (type, data) => {
    const signal = tracker.accept(type, data);
    if (type === 'turn_completed' || type === 'turn_error' || type === 'task_dispatched' || type === 'task_completed') {
      pc.observeEvent(type, data, { authoritative: true, taskResult: signal });
    }
  };
  const queues = new MessageQueues({
    store, agent, publish, hasPending: () => false, acceptsInstruction: () => false,
    isBusy: id => active.has(id), checkAvailable: () => {}, startWorkflow: async () => {},
    startDag: async () => {}, editDagPrompt: () => {}, cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: () => {},
  });
  const assistant = new PersonalAssistantService({ store, signal: ac.signal });
  pc = new ProjectControlService({
    home, store, agent, queues, assistant,
    registry: { has: () => true, get: () => undefined, cachedInfo: () => undefined },
    publish, isBusy: id => active.has(id), signal: ac.signal,
  });
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [ws.id], permissionCap: 'standard' });

  const sharedSession = store.createSession({ workspaceId: ws.id, title: '复用会话', harnessId: 'creaone-native', permissionMode: 'standard' });
  store.append(sharedSession.id, 'assistant', 'assistant_message', { turnId: 'old-turn-a', content: '样本 A 已通过' });

  const createdB = assistant.createProjectTaskDirect({
    workspaceId: ws.id, topicId: homeTopic.sessionId, title: '任务B', description: 'fail without output',
    autoStart: false, idempotencyKey: 'f05-b',
  });
  const taskB = pc.repository.task(createdB.taskId);
  await pc.assignTask(taskB.id, {
    expectedRevision: taskB.revision, requestId: 'f05-b-start',
    assigneeKind: 'agent', assigneeId: 'creaone-native', linkedSessionId: sharedSession.id,
  });
  const runB = pc.repository.taskDetail(taskB.id).runs[0];
  active.delete(sharedSession.id);
  publish('turn_error', { sessionId: sharedSession.id, turnId: runB.turnId, message: '本次引擎未输出' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  await pc.deliverPending();
  const feedbackB = store.all("SELECT payload_json FROM events WHERE session_id=? AND type='assistant_message'", homeTopic.sessionId);
  assert.equal(feedbackB.length, 1);
  assert.doesNotMatch(String(feedbackB[0].payload_json), /样本 A 已通过/, '失败无输出通知严禁夹带上一轮回答');
});

test('F06：守望改绑 B 并编辑后，从 A 原样重放创建请求必须报 40901 且不返回 B 的内容', async t => {
  const home = makeTempDir();
  const wsARoot = makeTempDir();
  const wsBRoot = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  const wsA = store.createWorkspace({ name: 'Alpha', kind: 'coding', rootPath: wsARoot });
  const wsB = store.createWorkspace({ name: 'Beta', kind: 'coding', rootPath: wsBRoot });
  t.after(() => {
    ac.abort();
    store.close();
    for (const d of [home, wsARoot, wsBRoot]) removeTempDir(d);
  });
  const assistant = new PersonalAssistantService({ store, signal: ac.signal });
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id], proactiveEnabled: true });

  const created = assistant.createWatch({
    kind: 'watch', title: 'A 初始守望', prompt: 'A 提示', workspaceId: wsA.id, originTopicId: homeTopic.sessionId,
    rule: { scheduleType: 'interval', everyMinutes: 10 }, idempotencyKey: 'f06-key',
  }).watch;
  assistant.updateWatch(created.id, {
    workspaceId: wsB.id, title: 'B 新标题', prompt: 'B 新提示', expectedRevision: created.revision,
  });
  assert.throws(
    () => assistant.createWatch({
      kind: 'watch', title: 'A 初始守望', prompt: 'A 提示', workspaceId: wsA.id, originTopicId: homeTopic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, idempotencyKey: 'f06-key',
    }),
    err => err.code === 40901,
  );
  assert.equal(store.get('SELECT COUNT(*) AS n FROM assistant_watches').n, 1, '冲突后不得重复建单');
});

test('G01：started.ready 后 finishOutbox 写入前异常时保留运行占用，禁止双活启动且停止/终态仅收尾一次', async t => {
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { TaskResultTracker } = await import('../src/runtime/activity-results.ts');
  const { execFileSync } = await import('node:child_process');
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');

  const home = makeTempDir();
  const repoDir = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  t.after(() => {
    ac.abort();
    store.close();
    removeTempDir(home);
    removeTempDir(repoDir);
  });
  writeFileSync(join(repoDir, 'a.txt'), 'init\n');
  execFileSync('git', ['-C', repoDir, 'init', '-q']);
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, '-c', 'user.name=T', '-c', 'user.email=t@t.local', 'commit', '-qm', 'init']);

  const ws = store.createWorkspace({ name: 'G01Repo', kind: 'coding', rootPath: repoDir });
  const active = new Map();
  let startCount = 0;
  let injectBeforeFinishOutbox = true;
  const tracker = new TaskResultTracker();
  let pc;
  const publish = (type, data) => {
    const signal = tracker.accept(type, data);
    if (type === 'turn_completed' || type === 'turn_error') {
      pc.observeEvent(type, data, { authoritative: true, taskResult: signal });
    }
  };
  const agent = {
    isActive: id => active.has(id),
    activeTurnId: id => active.get(id),
    hasBackgroundTasks: () => false,
    abort: async (id) => { active.delete(id); return true; },
    acceptsInstruction: () => false,
    start: (sessionId) => {
      startCount += 1;
      const turnId = `g01-turn-${startCount}`;
      active.set(sessionId, turnId);
      return { turnId, ready: Promise.resolve() };
    },
  };
  const queues = new MessageQueues({
    store, agent, publish, hasPending: () => false, acceptsInstruction: () => false,
    isBusy: id => active.has(id), checkAvailable: () => {}, startWorkflow: async () => {},
    startDag: async () => {}, editDagPrompt: () => {}, cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: () => {},
  });
  const writer = {
    run: async (op) => {
      if (op.type === 'finishOutbox' && op.state === 'dispatched' && injectBeforeFinishOutbox) {
        injectBeforeFinishOutbox = false;
        throw new Error('模拟提交前写入异常');
      }
      if (op.type === 'createSession') return store.createSession(op.input);
      if (op.type === 'appendEvent') return store.append(op.sessionId, op.role, op.eventType, op.payload, op.eventId, op.createdAt);
      return pc.repository.execute(op);
    },
  };
  const assistant = new PersonalAssistantService({ store, signal: ac.signal });
  pc = new ProjectControlService({
    home, store, writer, agent, queues, assistant,
    registry: { has: () => true, get: () => undefined, cachedInfo: () => undefined },
    publish, isBusy: id => active.has(id), signal: ac.signal,
  });
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [ws.id], permissionCap: 'standard' });

  const created = assistant.createProjectTaskDirect({
    workspaceId: ws.id, topicId: homeTopic.sessionId, title: 'G01 双活防护', description: 'run once',
    idempotencyKey: 'g01-key',
  });
  await pc.deliverPending();

  const taskAfter = pc.repository.task(created.taskId);
  const runAfter = pc.repository.run(created.runId);
  const outboxAfter = pc.repository.outbox(created.outboxId);
  assert.equal(outboxAfter.state, 'ambiguous');
  assert.equal(runAfter.status, 'running', '轮次仍在运行时应保留 running 占用，不得提前结算为 needs_review');
  assert.equal(taskAfter.status, 'in_progress');
  assert.equal(taskAfter.activeRunId, created.runId);
  assert.equal(runAfter.turnId, 'g01-turn-1');

  // 试图再次启动同一任务必须被硬拦截（含 assignTask / reassignTask 直调）。
  const savedActiveRunId = taskAfter.activeRunId;
  store.run("UPDATE project_tasks SET status='failed', active_run_id=NULL WHERE id=?", created.taskId);
  const fakeFailedTask = pc.repository.task(created.taskId);
  await assert.rejects(
    () => pc.assignTask(fakeFailedTask.id, {
      expectedRevision: fakeFailedTask.revision, requestId: 'g01-second-attempt',
      assigneeKind: 'agent', assigneeId: 'creaone-native',
    }),
    err => err.code === 40901,
  );
  assert.equal(startCount, 1, '首轮活跃期间绝不得启动第二个执行会话');

  // 恢复 active_run_id 并触发终态收尾，确认只收尾一次。
  store.run("UPDATE project_tasks SET status='in_progress', active_run_id=? WHERE id=?", savedActiveRunId, created.taskId);
  active.delete(runAfter.sessionId);
  publish('turn_completed', { sessionId: runAfter.sessionId, turnId: runAfter.turnId });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pc.repository.run(created.runId).status, 'succeeded');
  assert.equal(pc.repository.task(created.taskId).status, 'pending_acceptance');
  assert.equal(pc.repository.task(created.taskId).activeRunId, null);
});

test('G02：转派未指定关联会话时清空旧 linkedSessionId 并绑定新运行会话，迟到旧绑定不得覆盖', async t => {
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const home = makeTempDir();
  const wsRoot = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  const ws = store.createWorkspace({ name: 'G02', kind: 'coding', rootPath: wsRoot });
  t.after(() => {
    ac.abort();
    store.close();
    removeTempDir(home);
    removeTempDir(wsRoot);
  });

  const busy = new Set();
  const agent = {
    isActive: id => busy.has(id), activeTurnId: () => undefined, hasBackgroundTasks: () => false,
    abort: async () => true, acceptsInstruction: () => false,
    start: () => ({ turnId: `t-${Math.random()}`, ready: Promise.resolve() }),
  };
  const queues = new MessageQueues({
    store, agent, publish() {}, hasPending: () => false, acceptsInstruction: () => false,
    isBusy: id => busy.has(id), checkAvailable: () => {}, startWorkflow: async () => {},
    startDag: async () => {}, editDagPrompt: () => {}, cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: () => {},
  });
  const assistant = new PersonalAssistantService({ store, signal: ac.signal });
  const pc = new ProjectControlService({
    home, store, agent, queues, assistant,
    registry: { has: () => true, get: () => undefined, cachedInfo: () => undefined },
    publish() {}, isBusy: id => busy.has(id), signal: ac.signal,
  });
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [ws.id], permissionCap: 'standard' });

  const oldSession = store.createSession({ workspaceId: ws.id, title: '旧会话', harnessId: 'creaone-native', permissionMode: 'standard' });
  busy.add(oldSession.id);
  const created = assistant.createProjectTaskDirect({
    workspaceId: ws.id, topicId: homeTopic.sessionId, title: 'G02 转派会话', description: 'd', idempotencyKey: 'g02-k',
  });
  pc.repository.bindRunSession(created.runId, oldSession.id, created.taskId);
  await pc.deliverPending();
  assert.equal(pc.repository.task(created.taskId).linkedSessionId, oldSession.id);

  // 转派且不指定 linkedSessionId，应清空旧引用并绑定新执行会话。
  const taskBefore = pc.repository.task(created.taskId);
  await pc.reassignTask(taskBefore.id, {
    expectedRevision: taskBefore.revision, requestId: 'g02-reassign',
    assigneeKind: 'agent', assigneeId: 'creaone-native',
  });
  const detailAfter = pc.repository.taskDetail(created.taskId);
  const newRun = detailAfter.runs.find(r => r.id === detailAfter.activeRunId);
  assert.ok(newRun?.sessionId, '新运行应已绑定新会话');
  assert.notEqual(newRun.sessionId, oldSession.id);
  assert.equal(detailAfter.linkedSessionId, newRun.sessionId, '任务 linkedSessionId 应指向新运行会话而非旧会话');

  // 旧运行的迟到绑定必须被终态条件写拒绝，绝不得覆盖新运行的 linkedSessionId。
  assert.throws(
    () => pc.repository.bindRunSession(created.runId, oldSession.id, created.taskId),
    err => err.code === 40901,
  );
  assert.equal(pc.repository.task(created.taskId).linkedSessionId, newRun.sessionId);
});

test('G03 & G04：已选项目确认的旧卡升级重放不新建待确认卡；不同执行正文的手工摘要旧卡必须报 40901', async t => {
  const { AssistantToolController } = await import('../src/runtime/assistant-tools.ts');
  const { computeAssistantDraftFingerprintV1, computeAssistantDraftFingerprintE6deadd } = await import('../src/storage/personal-assistant-repository.ts');
  const { createHash } = await import('node:crypto');

  const home = makeTempDir();
  const wsARoot = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  const wsA = store.createWorkspace({ name: 'Alpha', kind: 'coding', rootPath: wsARoot });
  t.after(() => {
    ac.abort();
    store.close();
    removeTempDir(home);
    removeTempDir(wsARoot);
  });

  const assistant = new PersonalAssistantService({ store, signal: ac.signal });
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [wsA.id], permissionCap: 'standard' });
  const tools = new AssistantToolController(() => assistant);

  const canonicalKeyDigest = (value) => {
    const canon = (v) => {
      if (v === null || typeof v !== 'object') return JSON.stringify(v);
      if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
      return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
    };
    return createHash('sha256').update(canon(value)).digest('hex').slice(0, 24);
  };

  // G03：模拟 64880c9 / e6deadd 仅标题、无项目 -> 用户选定 wsA 确认的旧卡。
  for (const version of ['64880c9', 'e6deadd']) {
    const turnId = `g03-turn-${version}`;
    const title = `升级重放-${version}`;
    const oldKey = `proj:${turnId}:confirm:${canonicalKeyDigest({
      topicId: homeTopic.sessionId, workspaceId: null, title, description: '',
      harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
    })}`;
    const draft = assistant.createDraft({
      topicId: homeTopic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '请选择要执行的目标已授权项目（系统不会默认选第一个项目）',
      payload: { description: '' }, idempotencyKey: oldKey,
    }).draft;
    const confirmed = assistant.confirmDraft(draft.id, { expectedRevision: draft.revision, workspaceId: wsA.id });
    // 抹去 _originWorkspaceId 并换回旧版本指纹，精准还原历史老库已确认样本。
    const oldFp = version === '64880c9'
      ? computeAssistantDraftFingerprintV1({
          topicId: homeTopic.sessionId, draftKind: 'project_task', workspaceId: null,
          title, payload: { description: '' }, directExecute: false,
        })
      : computeAssistantDraftFingerprintE6deadd({
          topicId: homeTopic.sessionId, draftKind: 'project_task', workspaceId: null,
          title, summary: draft.summary, payload: { description: '' }, directExecute: false,
        });
    store.run(
      'UPDATE assistant_action_drafts SET request_fingerprint=?, payload_json=? WHERE id=?',
      oldFp, JSON.stringify({ description: '' }), draft.id,
    );

    const beforeDraftCount = store.get('SELECT COUNT(*) AS n FROM assistant_action_drafts').n;
    const beforeTaskCount = store.get('SELECT COUNT(*) AS n FROM project_tasks').n;
    const replayed = tools.requestProjectTask(
      { sessionId: homeTopic.sessionId, turnId },
      { title },
    );
    assert.equal(replayed.status, 'started', `${version} 已确认旧卡重放不应重新要求确认`);
    assert.equal(replayed.duplicate, true);
    assert.equal(replayed.taskId, confirmed.taskId);
    assert.equal(store.get('SELECT COUNT(*) AS n FROM assistant_action_drafts').n, beforeDraftCount);
    assert.equal(store.get('SELECT COUNT(*) AS n FROM project_tasks').n, beforeTaskCount);
  }

  // G04：模拟 e6deadd 手工摘要草案：title='执行 B'、summary='执行 A'、payload={}，重放明确传入 description='执行 B' 必须报 40901。
  const g04Draft = assistant.createDraft({
    topicId: homeTopic.sessionId, workspaceId: wsA.id, draftKind: 'project_task',
    title: '执行 B', summary: '执行 A', payload: {}, idempotencyKey: 'g04-manual-diff',
  }).draft;
  const g04OldFp = computeAssistantDraftFingerprintE6deadd({
    topicId: homeTopic.sessionId, draftKind: 'project_task', workspaceId: wsA.id,
    title: '执行 B', summary: '执行 A', payload: {}, directExecute: false,
  });
  store.run('UPDATE assistant_action_drafts SET request_fingerprint=? WHERE id=?', g04OldFp, g04Draft.id);
  assert.throws(
    () => assistant.createDraft({
      topicId: homeTopic.sessionId, workspaceId: wsA.id, draftKind: 'project_task',
      title: '执行 B', summary: '执行 A', payload: { description: '执行 B' }, idempotencyKey: 'g04-manual-diff',
    }),
    err => err.code === 40901,
    '摘要本身是有效正文且与新描述不同时必须拒绝等价迁移',
  );
  assert.equal(
    store.get('SELECT request_fingerprint AS fp FROM assistant_action_drafts WHERE id=?', g04Draft.id).fp,
    g04OldFp,
    '冲突后原指纹必须保持不变',
  );
});

test('G05：派发前短暂读取 outbox 失败后自动退回 pending 并恢复执行，不卡死在 dispatching', async t => {
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const home = makeTempDir();
  const wsRoot = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  const ws = store.createWorkspace({ name: 'G05', kind: 'coding', rootPath: wsRoot });
  let pc;
  t.after(() => {
    ac.abort();
    pc?.dispose();
    store.close();
    removeTempDir(home);
    removeTempDir(wsRoot);
  });

  let startCount = 0;
  let injectedOutboxReadError = false;
  const agent = {
    isActive: () => false, activeTurnId: () => undefined, hasBackgroundTasks: () => false,
    abort: async () => true, acceptsInstruction: () => false,
    start: () => {
      startCount += 1;
      return { turnId: `g05-turn-${startCount}`, ready: Promise.resolve() };
    },
  };
  const queues = new MessageQueues({
    store, agent, publish() {}, hasPending: () => false, acceptsInstruction: () => false,
    isBusy: () => false, checkAvailable: () => {}, startWorkflow: async () => {},
    startDag: async () => {}, editDagPrompt: () => {}, cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: () => {},
  });
  const assistant = new PersonalAssistantService({ store, signal: ac.signal });
  pc = new ProjectControlService({
    home, store, agent, queues, assistant,
    recoveryBackoffBaseMs: 25,
    registry: { has: () => true, get: () => undefined, cachedInfo: () => undefined },
    publish() {}, isBusy: () => false, signal: ac.signal,
    detectGitRepoStrict: async () => {
      if (!injectedOutboxReadError) {
        injectedOutboxReadError = true;
        const origOutbox = pc.repository.outbox.bind(pc.repository);
        let remaining = 2;
        pc.repository.outbox = (id) => {
          if (remaining > 0) {
            remaining -= 1;
            throw new Error('模拟短暂读取 outbox 失败');
          }
          pc.repository.outbox = origOutbox;
          return origOutbox(id);
        };
      }
      return null;
    },
  });
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [ws.id], permissionCap: 'standard' });

  const created = assistant.createProjectTaskDirect({
    workspaceId: ws.id, topicId: homeTopic.sessionId, title: 'G05 读取恢复', description: 'recover',
    idempotencyKey: 'g05-key',
  });
  await pc.deliverPending();
  assert.equal(startCount, 0, '短暂读取失败期间不得盲目启动');
  assert.equal(pc.repository.outbox(created.outboxId).state, 'dispatching');

  // 第二次扫描将 dispatching 退回 pending 并设置指数退避窗口；退避到期后自动成功派发。
  await pc.deliverPending();
  assert.equal(pc.repository.outbox(created.outboxId).state, 'pending');
  assert.equal(startCount, 0);
  await new Promise(resolve => setTimeout(resolve, 45));
  await pc.deliverPending();
  assert.equal(pc.repository.outbox(created.outboxId).state, 'dispatched');
  assert.equal(startCount, 1);
  assert.equal(pc.repository.run(created.runId).status, 'running');
});

test('G06：启动前产生被 .gitignore 忽略的产物时保留工作树；绑定失败且无新增内容时清理空目录与分支', async t => {
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { execFileSync } = await import('node:child_process');
  const { writeFileSync, existsSync } = await import('node:fs');
  const { join } = await import('node:path');

  const home = makeTempDir();
  const repoDir = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  t.after(() => {
    ac.abort();
    store.close();
    removeTempDir(home);
    removeTempDir(repoDir);
  });
  writeFileSync(join(repoDir, '.gitignore'), '*.ignored\n');
  writeFileSync(join(repoDir, 'a.txt'), 'init\n');
  execFileSync('git', ['-C', repoDir, 'init', '-q']);
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, '-c', 'user.name=T', '-c', 'user.email=t@t.local', 'commit', '-qm', 'init']);

  const ws = store.createWorkspace({ name: 'G06Repo', kind: 'coding', rootPath: repoDir });
  let mode = 'ignored_artifact';
  let pc;
  let ignoredCreatedPath = null;
  const agent = {
    isActive: () => false, activeTurnId: () => undefined, hasBackgroundTasks: () => false,
    abort: async () => true, acceptsInstruction: () => false,
    start: (sessionId) => {
      const s = store.session(sessionId);
      if (mode === 'ignored_artifact') {
        const wtPath = pc.repository.runs({ limit: 50 }).items.find(r => r.sessionId === sessionId)?.worktreePath;
        assert.ok(wtPath, '启动前应已创建并绑定隔离工作树');
        ignoredCreatedPath = join(wtPath, 'prepared.ignored');
        writeFileSync(ignoredCreatedPath, 'keep-me\n');
        throw new Error('模拟启动前异常但已落盘忽略文件');
      }
      return { turnId: `t-${s.id}`, ready: Promise.resolve() };
    },
  };
  const queues = new MessageQueues({
    store, agent, publish() {}, hasPending: () => false, acceptsInstruction: () => false,
    isBusy: () => false, checkAvailable: () => {}, startWorkflow: async () => {},
    startDag: async () => {}, editDagPrompt: () => {}, cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: () => {},
  });
  const writer = {
    run: async (op) => {
      if (mode === 'bind_fail' && op.type === 'bindRunSession') {
        throw new Error('模拟绑定会话写入失败');
      }
      if (op.type === 'createSession') return store.createSession(op.input);
      if (op.type === 'appendEvent') return store.append(op.sessionId, op.role, op.eventType, op.payload, op.eventId, op.createdAt);
      return pc.repository.execute(op);
    },
  };
  const assistant = new PersonalAssistantService({ store, signal: ac.signal });
  pc = new ProjectControlService({
    home, store, writer, agent, queues, assistant,
    registry: { has: () => true, get: () => undefined, cachedInfo: () => undefined },
    publish() {}, isBusy: () => false, signal: ac.signal,
  });
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [ws.id], permissionCap: 'standard' });

  // 场景 1：存在 .gitignore 忽略的新增产物时绝不能误删工作树。
  const c1 = assistant.createProjectTaskDirect({
    workspaceId: ws.id, topicId: homeTopic.sessionId, title: 'G06 忽略产物', description: 'd', idempotencyKey: 'g06-1',
  });
  await pc.deliverPending();
  const r1 = pc.repository.run(c1.runId);
  assert.ok(ignoredCreatedPath && r1.worktreePath && existsSync(ignoredCreatedPath), '新增被忽略文件必须保留现场');

  // 场景 2：绑定会话写入失败且零新增内容时，必须清理本次创建的目录与分支。
  mode = 'bind_fail';
  const branchesBefore = execFileSync('git', ['-C', repoDir, 'branch', '--list', 'creaone/wt/*']).toString('utf8').trim();
  const c2 = assistant.createProjectTaskDirect({
    workspaceId: ws.id, topicId: homeTopic.sessionId, title: 'G06 绑定失败', description: 'd', idempotencyKey: 'g06-2',
  });
  await pc.deliverPending();
  const r2 = pc.repository.run(c2.runId);
  assert.equal(r2.status, 'failed');
  assert.equal(r2.worktreePath, null);
  const branchesAfter = execFileSync('git', ['-C', repoDir, 'branch', '--list', 'creaone/wt/*']).toString('utf8').trim();
  assert.equal(branchesAfter, branchesBefore, '绑定失败后不应遗留新建的 creaone/wt/* 分支');
});

test('G08 & G09：失败通知不夹带无 turnId 的导入历史回答；无话题任务完成后 runBaselineSeqs 归零', async t => {
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { TaskResultTracker } = await import('../src/runtime/activity-results.ts');

  const home = makeTempDir();
  const wsRoot = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  const ws = store.createWorkspace({ name: 'G08', kind: 'coding', rootPath: wsRoot });
  t.after(() => {
    ac.abort();
    store.close();
    removeTempDir(home);
    removeTempDir(wsRoot);
  });

  const active = new Set();
  const tracker = new TaskResultTracker();
  let pc;
  const publish = (type, data) => {
    const signal = tracker.accept(type, data);
    if (type === 'turn_completed' || type === 'turn_error') {
      pc.observeEvent(type, data, { authoritative: true, taskResult: signal });
    }
  };
  const agent = {
    isActive: id => active.has(id), activeTurnId: () => undefined, hasBackgroundTasks: () => false,
    abort: async id => { active.delete(id); return true; }, acceptsInstruction: () => false,
    start: (sessionId, _input, _a, _b, _c, execution) => {
      active.add(sessionId);
      const turnId = `g08-turn-${execution.executionRunId}`;
      pc.repository.bindRunTurn(execution.executionRunId, turnId, sessionId, null);
      return { turnId, ready: Promise.resolve() };
    },
  };
  const queues = new MessageQueues({
    store, agent, publish, hasPending: () => false, acceptsInstruction: () => false,
    isBusy: id => active.has(id), checkAvailable: () => {}, startWorkflow: async () => {},
    startDag: async () => {}, editDagPrompt: () => {}, cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: () => {},
  });
  const assistant = new PersonalAssistantService({ store, signal: ac.signal });
  pc = new ProjectControlService({
    home, store, agent, queues, assistant,
    registry: { has: () => true, get: () => undefined, cachedInfo: () => undefined },
    publish, isBusy: id => active.has(id), signal: ac.signal,
  });
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [ws.id], permissionCap: 'standard' });

  // G08：本轮开始 -> 无 turnId 导入回答 -> 本轮失败，失败通知不得夹带导入内容。
  const shared = store.createSession({ workspaceId: ws.id, title: 'G08 会话', harnessId: 'creaone-native', permissionMode: 'standard' });
  const c1 = assistant.createProjectTaskDirect({
    workspaceId: ws.id, topicId: homeTopic.sessionId, title: 'G08 失败导入', description: 'd',
    autoStart: false, idempotencyKey: 'g08-1',
  });
  const t1 = pc.repository.task(c1.taskId);
  await pc.assignTask(t1.id, {
    expectedRevision: t1.revision, requestId: 'g08-1-start',
    assigneeKind: 'agent', assigneeId: 'creaone-native', linkedSessionId: shared.id,
  });
  const run1 = pc.repository.taskDetail(t1.id).runs[0];
  store.append(shared.id, 'system', 'turn_started', { turnId: run1.turnId });
  store.append(shared.id, 'assistant', 'assistant_message', { content: '不应夹带的导入回答', imported: 1 });
  active.delete(shared.id);
  publish('turn_error', { sessionId: shared.id, turnId: run1.turnId, message: '引擎崩溃' });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  await pc.deliverPending();
  const feedback = store.all("SELECT payload_json FROM events WHERE session_id=? AND type='assistant_message'", homeTopic.sessionId);
  assert.equal(feedback.length, 1);
  assert.doesNotMatch(String(feedback[0].payload_json), /不应夹带的导入回答/);

  // G09：连续完成 3 个无发起话题任务后，runBaselineSeqs 缓存必须为 0。
  for (let i = 0; i < 3; i += 1) {
    const pt = await pc.createTask({ workspaceId: ws.id, title: `普通任务-${i}`, description: 'd' });
    await pc.assignTask(pt.id, {
      expectedRevision: pt.revision, requestId: `g09-req-${i}`,
      assigneeKind: 'agent', assigneeId: 'creaone-native',
    });
    const pr = pc.repository.taskDetail(pt.id).runs[0];
    active.delete(pr.sessionId);
    publish('turn_completed', { sessionId: pr.sessionId, turnId: pr.turnId });
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(pc.runBaselineSeqs.size, 0, '无发起话题任务完成后 runBaselineSeqs 不得泄漏');
});

test('PersonalAssistantService 关停边界：close() 等待在途异步检查且中断后不撞库；dispose/abort 清零定时器', async t => {
  const home = makeTempDir();
  const wsRoot = makeTempDir();
  t.after(() => {
    removeTempDir(home);
    removeTempDir(wsRoot);
  });

  // 1. 在途 tickWatches 挂起期间调用 close()：等待探针放行后干净退出，不记账/不通知/不撞库。
  const store1 = new Store(home);
  const ws1 = store1.createWorkspace({ name: 'ShutdownRepo', kind: 'coding', rootPath: wsRoot });
  let probeStartedResolve;
  let releaseProbe;
  const probeStarted = new Promise(resolve => { probeStartedResolve = resolve; });
  const probeGate = new Promise(resolve => { releaseProbe = resolve; });
  const svc1 = new PersonalAssistantService({
    store: store1,
    probeRunner: async () => {
      probeStartedResolve();
      await probeGate;
      return { status: 'anomaly', matched: true, anomaly: true, summary: '关停后不得写入' };
    },
  });
  const topic1 = svc1.ensureHomeTopic();
  svc1.updateProfile({ authorizedWorkspaceIds: [ws1.id], proactiveEnabled: true, proactiveDailyCap: 10 });
  const { watch } = svc1.createWatch({
    kind: 'watch', title: '关停在途守望', prompt: 'check',
    workspaceId: ws1.id, originTopicId: topic1.sessionId,
    rule: { scheduleType: 'interval', everyMinutes: 10 },
    stopPolicy: 'once_on_trigger', notifyPolicy: 'on_anomaly', idempotencyKey: 'shutdown-inflight-1',
  });
  store1.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(Date.now() - 1000).toISOString(), watch.id);

  const tickPromise = svc1.tickWatches();
  await probeStarted;
  let closeResolved = false;
  const closePromise = svc1.close().then(() => { closeResolved = true; });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(closeResolved, false, 'close() 必须等待在途 tickWatches() 完全结束');

  releaseProbe();
  await Promise.all([tickPromise, closePromise]);
  assert.equal(closeResolved, true);
  assert.equal(store1.get('SELECT count(*) AS c FROM assistant_usage_turns').c, 0, '关停后中断的检查不得再写 usage');
  assert.equal(store1.get("SELECT count(*) AS c FROM execution_outbox WHERE delivery_kind='notification'").c, 0, '关停后不得再发通知');
  store1.close();

  // 2. 分别通过 dispose() 与 AbortController.abort() 关停已排期的 50ms 定时器，立即 close store 后不得触发撞库回调。
  for (const mode of ['dispose', 'abort']) {
    const subHome = makeTempDir();
    t.after(() => removeTempDir(subHome));
    const store2 = new Store(subHome);
    const ac = new AbortController();
    const svc2 = new PersonalAssistantService({ store: store2, signal: ac.signal });
    const topic2 = svc2.ensureHomeTopic();
    svc2.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 10 });
    const w2 = svc2.createWatch({
      kind: 'periodic', title: `timer-${mode}`, prompt: 'check',
      originTopicId: topic2.sessionId, rule: { scheduleType: 'interval', everyMinutes: 10 },
      notifyPolicy: 'always', idempotencyKey: `shutdown-timer-${mode}`,
    }).watch;
    store2.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(Date.now() - 1000).toISOString(), w2.id);
    svc2.reschedule();
    if (mode === 'dispose') svc2.dispose();
    else ac.abort();
    store2.close();
    await new Promise(resolve => setTimeout(resolve, 120));
  }
});

test('PersonalAssistantService 调度容错：瞬时异常后自动恢复、分支隔离、指数退避限速与关停不重排', async t => {
  const waitFor = async (predicate, label, timeoutMs = 1500) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.fail(`等待超时：${label}`);
  };

  // 场景 1：定时回调 tickWatches 瞬时 reject 一次 -> 记录诊断、同周期 memory upkeep 不被拖死、自动重排并在下一次成功。
  {
    const home = makeTempDir();
    const store = new Store(home);
    const errors = [];
    let svc;
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    svc = new PersonalAssistantService({
      store,
      schedulerRetryBaseMs: 60,
      schedulerRetryMaxMs: 240,
      onSchedulerError: event => errors.push(event),
    });
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, memoryUpkeepEnabled: true, proactiveDailyCap: 10, memoryUpkeepDailyCap: 5 });
    const w = svc.createWatch({
      kind: 'periodic', title: '瞬时异常恢复', prompt: 'check',
      originTopicId: topic.sessionId, rule: { scheduleType: 'interval', everyMinutes: 10 },
      notifyPolicy: 'always', idempotencyKey: 'sched-transient-watch',
    }).watch;
    const pastIso = new Date(Date.now() - 1000).toISOString();
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', pastIso, w.id);
    store.run("UPDATE assistant_profile SET next_memory_upkeep_at=? WHERE id='default'", pastIso);

    const origTick = svc.tickWatches.bind(svc);
    let attempts = 0;
    let upkeepRuns = 0;
    const origUpkeep = svc.tickMemoryUpkeep.bind(svc);
    svc.tickWatches = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('模拟瞬时守望异常');
      return origTick();
    };
    svc.tickMemoryUpkeep = () => {
      const res = origUpkeep();
      if (res.ran) upkeepRuns += 1;
      return res;
    };

    svc.reschedule();
    await waitFor(() => attempts >= 1 && errors.length >= 1, '首次 tickWatches 异常被捕获并记录诊断');
    assert.equal(errors[0].phase, 'watch_tick');
    assert.equal(errors[0].consecutiveFailures, 1);
    assert.match(errors[0].message, /模拟瞬时守望异常/);
    assert.equal(upkeepRuns, 1, '守望抛错不得拖死同周期记忆整理');
    assert.equal(svc.getSchedulerStatus().timerArmed, true, '异常后必须继续安排重排定时器');

    await waitFor(() => attempts >= 2 && svc.getSchedulerStatus().consecutiveFailures === 0, '下一次定时触发自动恢复成功');
    assert.equal(store.get('SELECT count(*) AS c FROM execution_outbox WHERE delivery_kind=?', 'notification').c, 1);
  }

  // 场景 2：start() 初次扫描失败 -> 仍执行 memory upkeep、记录 start 诊断并自动重排恢复。
  {
    const home = makeTempDir();
    const store = new Store(home);
    const errors = [];
    let svc;
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    svc = new PersonalAssistantService({
      store,
      schedulerRetryBaseMs: 60,
      schedulerRetryMaxMs: 240,
      onSchedulerError: event => errors.push(event),
    });
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, memoryUpkeepEnabled: true, proactiveDailyCap: 10, memoryUpkeepDailyCap: 5 });
    const w = svc.createWatch({
      kind: 'periodic', title: '启动异常恢复', prompt: 'check',
      originTopicId: topic.sessionId, rule: { scheduleType: 'interval', everyMinutes: 10 },
      notifyPolicy: 'always', idempotencyKey: 'sched-start-fail',
    }).watch;
    const pastIso = new Date(Date.now() - 1000).toISOString();
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', pastIso, w.id);
    store.run("UPDATE assistant_profile SET next_memory_upkeep_at=? WHERE id='default'", pastIso);

    const origTick = svc.tickWatches.bind(svc);
    let attempts = 0;
    svc.tickWatches = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('模拟启动扫描异常');
      return origTick();
    };

    await svc.start();
    assert.equal(attempts, 1);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].phase, 'start');
    assert.equal(svc.getSchedulerStatus().timerArmed, true, 'start 失败后必须仍安排恢复定时器');
    assert.equal(store.get('SELECT count(*) AS c FROM assistant_usage_turns WHERE kind=?', 'memory_upkeep').c, 1);

    await waitFor(() => attempts >= 2 && svc.getSchedulerStatus().consecutiveFailures === 0, 'start 失败后后续定时器恢复成功');
  }

  // 场景 3：tickMemoryUpkeep 异常不拖死守望。
  {
    const home = makeTempDir();
    const store = new Store(home);
    const errors = [];
    let svc;
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    svc = new PersonalAssistantService({
      store,
      schedulerRetryBaseMs: 60,
      schedulerRetryMaxMs: 240,
      onSchedulerError: event => errors.push(event),
    });
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, memoryUpkeepEnabled: true, proactiveDailyCap: 10, memoryUpkeepDailyCap: 5 });
    const w = svc.createWatch({
      kind: 'periodic', title: '整理异常不拖死守望', prompt: 'check',
      originTopicId: topic.sessionId, rule: { scheduleType: 'interval', everyMinutes: 10 },
      notifyPolicy: 'always', idempotencyKey: 'sched-upkeep-fail',
    }).watch;
    const pastIso = new Date(Date.now() - 1000).toISOString();
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', pastIso, w.id);
    store.run("UPDATE assistant_profile SET next_memory_upkeep_at=? WHERE id='default'", pastIso);

    const origUpkeep = svc.tickMemoryUpkeep.bind(svc);
    let upkeepAttempts = 0;
    svc.tickMemoryUpkeep = () => {
      upkeepAttempts += 1;
      if (upkeepAttempts === 1) throw new Error('模拟记忆整理异常');
      return origUpkeep();
    };

    await svc.start();
    assert.equal(errors.length, 1);
    assert.equal(errors[0].phase, 'memory_upkeep');
    assert.equal(svc.getSchedulerStatus().timerArmed, true);
    assert.equal(store.get('SELECT count(*) AS c FROM execution_outbox WHERE delivery_kind=?', 'notification').c, 1, '整理异常不得拖死守望');
    await waitFor(() => upkeepAttempts >= 2 && svc.getSchedulerStatus().consecutiveFailures === 0, '记忆整理异常后下一次定时恢复成功');
  }

  // 场景 4：持续异常指数退避限速（60 -> 120 -> 240）且关停后严格禁止重排。
  {
    const home = makeTempDir();
    const store = new Store(home);
    const errors = [];
    let svc;
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    svc = new PersonalAssistantService({
      store,
      schedulerRetryBaseMs: 60,
      schedulerRetryMaxMs: 240,
      onSchedulerError: event => errors.push(event),
    });
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 10 });
    const w = svc.createWatch({
      kind: 'periodic', title: '持续异常限速', prompt: 'check',
      originTopicId: topic.sessionId, rule: { scheduleType: 'interval', everyMinutes: 10 },
      notifyPolicy: 'always', idempotencyKey: 'sched-persistent-fail',
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(Date.now() - 1000).toISOString(), w.id);

    let attempts = 0;
    svc.tickWatches = async () => {
      attempts += 1;
      throw new Error(`持续失败-${attempts}`);
    };

    await svc.start();
    await waitFor(() => errors.length >= 3, '观察到至少 3 次退避重试');
    assert.deepEqual(errors.slice(0, 3).map(e => e.backoffMs), [60, 120, 240]);
    const countBeforeExtra = attempts;
    await new Promise(resolve => setTimeout(resolve, 140));
    assert.ok(attempts - countBeforeExtra <= 1, '达到 240ms 最大退避后不得出现 50ms 忙循环');

    await svc.close();
    assert.equal(svc.getSchedulerStatus().timerArmed, false, '关停后严格禁止保留或重排定时器');
    const attemptsAfterClose = attempts;
    store.close();
    await new Promise(resolve => setTimeout(resolve, 180));
    assert.equal(attempts, attemptsAfterClose, '关停后不得再触发任何调度重试');
  }
});

test('H01 & H03：异步预检挂起时停止/转派零旧轮次启动；预检失败与早到终态均正确收敛并清缓存', async t => {
  const { execFileSync } = await import('node:child_process');
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');
  const { HarnessRegistry } = await import('../src/runtime/harnesses/registry.ts');
  const { NativeAdapter } = await import('../src/runtime/harnesses/native-adapter.ts');
  const { GitCheckpoints } = await import('../src/storage/git-checkpoints.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const { PermissionGate } = await import('../src/runtime/permission-gate.ts');
  const { DatabaseWriter } = await import('../src/storage/database-writer.ts');
  const { TaskResultTracker } = await import('../src/runtime/activity-results.ts');

  const home = makeTempDir();
  const repoDir = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  const writer = new DatabaseWriter(home);
  let assistant;
  let pc;
  let router;
  let pauseEnteredResolve;
  let releasePause;
  let pauseEntered = new Promise(resolve => { pauseEnteredResolve = resolve; });
  let pauseGate = new Promise(resolve => { releasePause = resolve; });
  const resetPause = () => {
    pauseEntered = new Promise(resolve => { pauseEnteredResolve = resolve; });
    pauseGate = new Promise(resolve => { releasePause = resolve; });
  };
  t.after(async () => {
    releasePause?.();
    ac.abort();
    pc?.dispose();
    await assistant?.close();
    try { await router?.close(); } finally { await writer.close(); }
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(repoDir);
  });

  writeFileSync(join(repoDir, 'index.ts'), 'export const v = 1;\n');
  execFileSync('git', ['-C', repoDir, 'init', '-q']);
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, '-c', 'user.name=T', '-c', 'user.email=t@t.local', 'commit', '-qm', 'init']);

  const ws = store.createWorkspace({ name: 'H01Repo', kind: 'coding', rootPath: repoDir });
  const adapterCalls = [];
  const tracker = new TaskResultTracker();
  let resolveMode = 'pause';

  const fakeNativeLoop = { isActive: () => false, run: () => {}, close: async () => {} };
  const fakeNativeSelect = () => ({ id: 'm1', provider: { id: 'p1', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', models: ['m1'] } });
  const nativeAdapter = new NativeAdapter(fakeNativeLoop, store, { select: fakeNativeSelect });
  const fakeExternalAdapter = {
    id: 'codex',
    kind: 'cli',
    label: 'Mock Codex',
    capabilities: { canBeMaster: true, supportsSteering: false },
    probe: async () => ({ available: true, version: '1.0.0' }),
    run: async (req, callbacks) => {
      adapterCalls.push({
        sessionId: req.sessionId,
        turnId: req.turnId,
        cwd: req.cwd,
        abortedAtEntry: Boolean(req.signal?.aborted),
      });
      if (req.signal?.aborted) return;
      callbacks?.delivered?.();
      callbacks?.emit?.('text_delta', { delta: 'ok' });
    },
  };
  const registry = new HarnessRegistry([nativeAdapter, fakeExternalAdapter], () => ({}));
  // 直接覆盖实例方法以精确模拟异步预检挂起（刻意忽略 signal 验证 raceWithAbort）、返回 null 与抛错。
  registry.resolveExecutableAsync = async () => {
    if (resolveMode === 'pause') {
      resolveMode = 'ok';
      pauseEnteredResolve();
      await pauseGate;
      return process.execPath;
    }
    if (resolveMode === 'missing') return null;
    if (resolveMode === 'throw') throw new Error('模拟异步路径解析异常');
    return process.execPath;
  };
  const publish = (type, data) => {
    const signal = tracker.accept(type, data);
    if (pc) pc.observeEvent(type, data, { authoritative: true, taskResult: signal });
  };
  router = new SessionRouter({
    store,
    writer,
    native: nativeAdapter,
    registry,
    checkpoints: new GitCheckpoints(store, home),
    snapshots: new Snapshots(store, home),
    gate: new PermissionGate(store, () => {}),
    publish,
  });
  const queues = new MessageQueues({
    store, agent: router, publish, hasPending: () => false, acceptsInstruction: () => false,
    isBusy: id => router.isActive(id), checkAvailable: () => {}, startWorkflow: async () => {},
    startDag: async () => {}, editDagPrompt: () => {}, cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: () => {},
  });
  assistant = new PersonalAssistantService({ store, signal: ac.signal });
  pc = new ProjectControlService({
    home, store, writer, agent: router, queues, registry, assistant,
    publish, isBusy: id => router.isActive(id), signal: ac.signal,
  });
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [ws.id], permissionCap: 'standard', defaultHarnessId: 'codex' });

  // 场景 1（H01 停止）：预检挂起期间 cancelTask -> 放行后零消息、零 turn_started、零适配器调用、旧投递已取消。
  const cStop = assistant.createProjectTaskDirect({
    workspaceId: ws.id, topicId: homeTopic.sessionId, title: 'H01 停止', description: 'stop-preflight',
    harnessId: 'codex', idempotencyKey: 'h01-stop',
  });
  const deliverStop = pc.deliverPending();
  await pauseEntered;
  const runStopBefore = pc.repository.run(cStop.runId);
  const taskStopBefore = pc.repository.task(cStop.taskId);
  await pc.cancelTask(cStop.taskId, taskStopBefore.revision, '用户在预检中取消');
  releasePause();
  await deliverStop;
  assert.equal(pc.repository.run(cStop.runId).status, 'cancelled');
  assert.equal(pc.repository.outbox(cStop.outboxId).state, 'cancelled');
  assert.equal(adapterCalls.filter(c => c.sessionId === runStopBefore.sessionId).length, 0, '停止后旧轮次严禁进入适配器');
  assert.equal(
    store.get("SELECT count(*) AS n FROM events WHERE session_id=? AND type IN ('user_message','turn_started')", runStopBefore.sessionId).n,
    0, '停止后旧轮次严禁新增用户消息或 turn_started',
  );
  assert.equal(pc.activeStartedRunByTask.size, 0, '停止后内存 task 登记应已清空');
  assert.equal(pc.activeStartedRunByRunId.size, 0, '停止后内存 run 登记应已清空');

  // 场景 2（H01 转派）：预检挂起期间 reassignTask -> 旧投递 cancelled、旧会话零进入适配器、新运行正常执行。
  resetPause();
  resolveMode = 'pause';
  const cReassign = assistant.createProjectTaskDirect({
    workspaceId: ws.id, topicId: homeTopic.sessionId, title: 'H01 转派', description: 'reassign-preflight',
    harnessId: 'codex', idempotencyKey: 'h01-reassign',
  });
  const deliverReassign = pc.deliverPending();
  await pauseEntered;
  const oldRun = pc.repository.run(cReassign.runId);
  const taskBeforeReassign = pc.repository.task(cReassign.taskId);
  const reassignPromise = pc.reassignTask(cReassign.taskId, {
    expectedRevision: taskBeforeReassign.revision,
    requestId: 'h01-reassign-req',
    assigneeKind: 'agent',
    assigneeId: 'codex',
  });
  await new Promise(resolve => setTimeout(resolve, 25));
  releasePause();
  await Promise.all([reassignPromise, deliverReassign]);
  const oldOutboxAfter = pc.repository.outbox(cReassign.outboxId);
  assert.equal(oldOutboxAfter.state, 'cancelled', '转派后旧在途投递必须关闭为 cancelled，不得残留 dispatching');
  assert.equal(adapterCalls.filter(c => c.sessionId === oldRun.sessionId).length, 0, '转派后旧轮次严禁进入适配器');
  assert.equal(
    store.get("SELECT count(*) AS n FROM events WHERE session_id=? AND type IN ('user_message','turn_started')", oldRun.sessionId).n,
    0, '转派后旧会话严禁新增用户消息或 turn_started',
  );
  await pc.deliverPending();
  const reassignDeadline = Date.now() + 1000;
  while (Date.now() < reassignDeadline && !adapterCalls.some(c => c.sessionId !== oldRun.sessionId)) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(adapterCalls.some(c => c.sessionId !== oldRun.sessionId), '转派后的新运行应正常启动进入适配器');

  // 场景 3（H03 预检失败：返回 null 与抛错）：任务必须显式 failed、释放占用与缓存，且保留真实原因。
  for (const mode of ['missing', 'throw']) {
    resolveMode = mode;
    const cFail = assistant.createProjectTaskDirect({
      workspaceId: ws.id, topicId: homeTopic.sessionId, title: `H03-${mode}`, description: 'preflight-fail',
      harnessId: 'codex', idempotencyKey: `h03-${mode}`,
    });
    await pc.deliverPending();
    const r = pc.repository.run(cFail.runId);
    const task = pc.repository.task(cFail.taskId);
    assert.equal(r.status, 'failed', `${mode} 预检失败必须落为 failed`);
    assert.equal(task.status, 'failed');
    assert.equal(task.activeRunId, null);
    assert.doesNotMatch(String(r.reason ?? ''), /派发回执写入失败/);
    assert.equal(pc.activeStartedRunByTask.size, 0);
    assert.equal(pc.activeStartedRunByRunId.size, 0);
    assert.equal(pc.activeStartedRunByTurnId.size, 0);
  }

  // 场景 4（H03 早到终态事件）：start 返回后、finishOutbox 落库绑定 turnId 前先到达 turn_completed，绑定后应立即结算为 succeeded 并清理缓存。
  const cEarly = assistant.createProjectTaskDirect({
    workspaceId: ws.id, topicId: homeTopic.sessionId, title: 'H03 早到终态', description: 'early-outcome',
    harnessId: 'codex', autoStart: false, idempotencyKey: 'h03-early',
  });
  const earlySession = store.createSession({ workspaceId: ws.id, title: 'H03早到会话', harnessId: 'codex', permissionMode: 'standard' });
  const earlyTurnId = 'h03-early-turn-1';
  const origStart = router.start.bind(router);
  const origIsActive = router.isActive.bind(router);
  const origWriterRun = writer.run.bind(writer);
  let earlyPublished = false;
  router.isActive = id => (id === earlySession.id ? false : origIsActive(id));
  router.start = (sessionId, ...rest) => {
    if (sessionId !== earlySession.id) return origStart(sessionId, ...rest);
    return { turnId: earlyTurnId, ready: Promise.resolve() };
  };
  writer.run = async (op) => {
    if (!earlyPublished && op?.type === 'finishOutbox' && op?.receipt?.turnId === earlyTurnId) {
      earlyPublished = true;
      publish('turn_completed', { sessionId: earlySession.id, turnId: earlyTurnId });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(pc.earlyTurnOutcomes.has(earlyTurnId), true, '绑定落库前早到终态必须暂存到 earlyTurnOutcomes');
    }
    return origWriterRun(op);
  };
  try {
    const taskEarly = pc.repository.task(cEarly.taskId);
    await pc.assignTask(taskEarly.id, {
      expectedRevision: taskEarly.revision,
      requestId: 'h03-early-req',
      assigneeKind: 'agent',
      assigneeId: 'codex',
      linkedSessionId: earlySession.id,
    });
    const earlyDeadline = Date.now() + 1000;
    while (Date.now() < earlyDeadline && pc.repository.taskDetail(cEarly.taskId).runs[0]?.status !== 'succeeded') {
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    const earlyRun = pc.repository.taskDetail(cEarly.taskId).runs[0];
    assert.ok(earlyRun, '早到终态场景应已创建执行记录');
    assert.equal(earlyPublished, true, '应在 finishOutbox 落库前触发早到终态事件');
    assert.equal(earlyRun.status, 'succeeded', '早到终态事件在绑定后必须立即收敛为 succeeded');
    assert.equal(pc.earlyTurnOutcomes.has(earlyTurnId), false, '早到终态缓存消费后必须清理');
    assert.equal(pc.activeStartedRunByTask.size, 0);
    assert.equal(pc.activeStartedRunByRunId.size, 0);
    assert.equal(pc.activeStartedRunByTurnId.size, 0);
  } finally {
    router.start = origStart;
    router.isActive = origIsActive;
    writer.run = origWriterRun;
  }
});

test('H02 & H07：权限变更确认后重放不双建任务；显式键按持久状态返回 started/cancelled/expired 且冲突报 40901', async t => {
  const home = makeTempDir();
  const wsARoot = makeTempDir();
  const wsBRoot = makeTempDir();
  let store = new Store(home);
  let assistant;
  t.after(async () => {
    await assistant?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    for (const d of [home, wsARoot, wsBRoot]) removeTempDir(d);
  });

  const wsA = store.createWorkspace({ name: 'Alpha', kind: 'coding', rootPath: wsARoot });
  const wsB = store.createWorkspace({ name: 'Beta', kind: 'coding', rootPath: wsBRoot });
  assistant = new PersonalAssistantService({ store });
  const tools = new AssistantToolController(() => assistant);
  const homeTopic = assistant.ensureHomeTopic();

  // H02：只读权限指定项目 A -> 生成待确认卡 -> 改标准权限并确认 -> 重放同参数必须返回原已确认任务。
  assistant.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id], permissionCap: 'read_only' });
  const first = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'h02-turn' },
    { title: '执行回归', workspaceId: wsA.id, description: '跑测试' },
  );
  assert.equal(first.status, 'awaiting_confirmation');
  assert.equal(first.duplicate, false);

  assistant.updateProfile({ permissionCap: 'standard' });
  const confirmed = assistant.confirmDraft(first.draft.id, { expectedRevision: first.draft.revision, workspaceId: wsA.id });
  const replayed = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'h02-turn' },
    { title: '执行回归', workspaceId: wsA.id, description: '跑测试' },
  );
  assert.equal(replayed.status, 'started');
  assert.equal(replayed.duplicate, true);
  assert.equal(replayed.taskId, confirmed.taskId);
  assert.equal(store.get('SELECT count(*) AS n FROM assistant_action_drafts').n, 1);
  assert.equal(store.get('SELECT count(*) AS n FROM project_tasks').n, 1);
  assert.equal(store.get('SELECT count(*) AS n FROM execution_runs').n, 1);
  assert.equal(store.get('SELECT count(*) AS n FROM execution_outbox').n, 1);

  // 重启后再次重放仍返回原结果。
  await assistant.close();
  store.close();
  store = new Store(home);
  assistant = new PersonalAssistantService({ store });
  const afterRestart = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'h02-turn' },
    { title: '执行回归', workspaceId: wsA.id, description: '跑测试' },
  );
  assert.equal(afterRestart.status, 'started');
  assert.equal(afterRestart.duplicate, true);
  assert.equal(afterRestart.taskId, confirmed.taskId);

  // 不同项目或不同正文必须报 40901，不得误合并。
  const otherProj = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'h02-turn' },
    { title: '执行回归', workspaceId: wsB.id, description: '跑测试' },
  );
  assert.notEqual(otherProj.taskId, confirmed.taskId, '不同项目应为独立任务');

  // H07：显式键：未指定项目 -> 用户选定项目确认 -> 显式键重放必须返回 started + taskId。
  const expDraft = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'h07-turn' },
    { title: '显式键任务', description: '正文', idempotencyKey: 'h07-explicit-confirmed' },
  );
  assert.equal(expDraft.status, 'awaiting_confirmation');
  const expConfirmed = assistant.confirmDraft(expDraft.draft.id, { expectedRevision: expDraft.draft.revision, workspaceId: wsA.id });
  const expReplay = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'h07-turn' },
    { title: '显式键任务', description: '正文', idempotencyKey: 'h07-explicit-confirmed' },
  );
  assert.equal(expReplay.status, 'started');
  assert.equal(expReplay.duplicate, true);
  assert.equal(expReplay.taskId, expConfirmed.taskId);

  // 显式键正文冲突报 40901。
  assert.throws(
    () => tools.requestProjectTask(
      { sessionId: homeTopic.sessionId, turnId: 'h07-turn' },
      { title: '显式键任务', description: '不同正文', idempotencyKey: 'h07-explicit-confirmed' },
    ),
    err => err.code === 40901,
  );

  // 显式键已取消与已过期状态重放，外层 status 必须与持久状态一致。
  const expCancelled = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'h07-turn-c' },
    { title: '待取消', description: '正文', idempotencyKey: 'h07-cancelled' },
  );
  assistant.cancelDraft(expCancelled.draft.id, expCancelled.draft.revision);
  const replayedCancel = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'h07-turn-c' },
    { title: '待取消', description: '正文', idempotencyKey: 'h07-cancelled' },
  );
  assert.equal(replayedCancel.status, 'cancelled');
  assert.equal(replayedCancel.duplicate, true);

  const expExpired = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'h07-turn-e' },
    { title: '待过期', description: '正文', idempotencyKey: 'h07-expired' },
  );
  store.run('UPDATE assistant_action_drafts SET expires_at=? WHERE id=?', '2020-01-01T00:00:00.000Z', expExpired.draft.id);
  const replayedExpired = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'h07-turn-e' },
    { title: '待过期', description: '正文', idempotencyKey: 'h07-expired' },
  );
  assert.equal(replayedExpired.status, 'expired');
  assert.equal(replayedExpired.duplicate, true);
});

test('H04 & H05：探测后短暂读取配置失败自动恢复；反复读状态失败复用单一会话且有退避并让出其他任务', async t => {
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const home = makeTempDir();
  const wsRoot = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  const ws = store.createWorkspace({ name: 'H04', kind: 'coding', rootPath: wsRoot });
  let assistant;
  let pc;
  t.after(async () => {
    ac.abort();
    pc?.dispose();
    await assistant?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(wsRoot);
  });

  const startedSessions = [];
  const agent = {
    isActive: () => false, activeTurnId: () => undefined, hasBackgroundTasks: () => false,
    abort: async () => true, acceptsInstruction: () => false,
    start: (sessionId) => {
      startedSessions.push(sessionId);
      return { turnId: `h04-turn-${startedSessions.length}`, ready: Promise.resolve() };
    },
  };
  const queues = new MessageQueues({
    store, agent, publish() {}, hasPending: () => false, acceptsInstruction: () => false,
    isBusy: () => false, checkAvailable: () => {}, startWorkflow: async () => {},
    startDag: async () => {}, editDagPrompt: () => {}, cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: () => {},
  });
  assistant = new PersonalAssistantService({ store, signal: ac.signal });
  let injectProfileErrorOnce = false;
  let remainingOutboxReadFailures = 0;
  let failingOutboxId = '';
  pc = new ProjectControlService({
    home, store, agent, queues, assistant,
    recoveryBackoffBaseMs: 25,
    registry: { has: () => true, get: () => undefined, cachedInfo: () => undefined },
    publish() {}, isBusy: () => false, signal: ac.signal,
    detectGitRepoStrict: async () => {
      if (injectProfileErrorOnce) {
        injectProfileErrorOnce = false;
        const origGetProfile = pc.assistantRepo.getProfile.bind(pc.assistantRepo);
        let first = true;
        pc.assistantRepo.getProfile = () => {
          if (first) {
            first = false;
            throw new Error('模拟短暂读取助手配置失败');
          }
          pc.assistantRepo.getProfile = origGetProfile;
          return origGetProfile();
        };
      }
      if (remainingOutboxReadFailures > 0 && failingOutboxId) {
        const origOutbox = pc.repository.outbox.bind(pc.repository);
        pc.repository.outbox = (id) => {
          if (id === failingOutboxId && remainingOutboxReadFailures > 0) {
            remainingOutboxReadFailures -= 1;
            const err = new Error('模拟反复短暂读取 outbox 失败');
            if (remainingOutboxReadFailures === 0) pc.repository.outbox = origOutbox;
            throw err;
          }
          return origOutbox(id);
        };
      }
      return null;
    },
  });
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [ws.id], permissionCap: 'standard' });

  // H04：探测后 getProfile() 抛错一次 -> 不卡死在 dispatching，退避后自动恢复派发。
  injectProfileErrorOnce = true;
  const c1 = assistant.createProjectTaskDirect({
    workspaceId: ws.id, topicId: homeTopic.sessionId, title: 'H04 配置瞬时失败', description: 'd', idempotencyKey: 'h04-1',
  });
  await pc.deliverPending();
  assert.equal(startedSessions.length, 0);
  await new Promise(resolve => setTimeout(resolve, 60));
  await pc.deliverPending();
  assert.equal(pc.repository.outbox(c1.outboxId).state, 'dispatched');
  assert.equal(startedSessions.length, 1);

  // H05：连续 4 次读取 outbox 失败 -> 期间仅创建 1 个项目会话且另一正常任务能立即派发，最终只启动 1 次。
  const sessionsBeforeH05 = store.get('SELECT count(*) AS n FROM sessions').n;
  remainingOutboxReadFailures = 4;
  const c2 = assistant.createProjectTaskDirect({
    workspaceId: ws.id, topicId: homeTopic.sessionId, title: 'H05 反复读失败', description: 'd', idempotencyKey: 'h05-1',
  });
  failingOutboxId = c2.outboxId;
  const cNormal = assistant.createProjectTaskDirect({
    workspaceId: ws.id, topicId: homeTopic.sessionId, title: 'H05 正常任务', description: 'd', idempotencyKey: 'h05-normal',
  });
  await pc.deliverPending();
  assert.equal(pc.repository.outbox(cNormal.outboxId).state, 'dispatched', '正常任务不得被故障任务阻塞');
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline && store.get('SELECT state FROM execution_outbox WHERE id=?', c2.outboxId).state !== 'dispatched') {
    await new Promise(resolve => setTimeout(resolve, 40));
    await pc.deliverPending();
  }
  assert.equal(pc.repository.outbox(c2.outboxId).state, 'dispatched');
  const sessionsCreatedForH05 = store.get('SELECT count(*) AS n FROM sessions').n - sessionsBeforeH05;
  assert.equal(sessionsCreatedForH05, 2, '故障任务与正常任务各应只创建 1 个执行会话，不得反复新建多余会话');
});

test('H06 & H08：守望游标写入失败暂存待结算不重复探针并上报诊断；重排连续失败正确指数退避', async t => {
  const waitFor = async (predicate, label, timeoutMs = 1500) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.fail(`等待超时：${label}`);
  };

  // H06：SQLite 触发器仅阻断 assistant_watches.next_due_at 更新 -> 不重跑探针、记录诊断、同批正常守望仍推进。
  {
    const home = makeTempDir();
    const store = new Store(home);
    const errors = [];
    let svc;
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    const probeCounts = new Map();
    svc = new PersonalAssistantService({
      store,
      schedulerRetryBaseMs: 80,
      schedulerRetryMaxMs: 240,
      onSchedulerError: event => errors.push(event),
      probeRunner: async (w) => {
        probeCounts.set(w.id, (probeCounts.get(w.id) ?? 0) + 1);
        return { status: 'normal', matched: false, anomaly: false, summary: '未命中' };
      },
    });
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 2 });
    const wBlocked = svc.createWatch({
      kind: 'watch', title: '游标受阻守望', prompt: 'p',
      originTopicId: topic.sessionId, rule: { scheduleType: 'interval', everyMinutes: 10 },
      watchCondition: { probeType: 'file_exists', path: 'x' }, idempotencyKey: 'h06-blocked',
    }).watch;
    const wHealthy = svc.createWatch({
      kind: 'watch', title: '健康守望', prompt: 'p',
      originTopicId: topic.sessionId, rule: { scheduleType: 'interval', everyMinutes: 10 },
      watchCondition: { probeType: 'file_exists', path: 'y' }, idempotencyKey: 'h06-healthy',
    }).watch;
    const pastIso = new Date(Date.now() - 1000).toISOString();
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id IN (?, ?)', pastIso, wBlocked.id, wHealthy.id);
    store.db.exec(`
      CREATE TRIGGER block_h06_cursor BEFORE UPDATE OF next_due_at ON assistant_watches
      WHEN OLD.id = '${wBlocked.id}'
      BEGIN SELECT RAISE(ABORT, 'disk full cursor update'); END;
    `);

    await svc.start();
    await new Promise(resolve => setTimeout(resolve, 260));
    assert.equal(probeCounts.get(wBlocked.id), 1, '游标写入失败期间不得重复调用探针');
    assert.ok(errors.length >= 1, '存储异常必须进入诊断回调');
    assert.ok(Date.parse(svc.repository.getWatch(wHealthy.id).nextDueAt) > Date.now(), '同批正常守望仍应正常推进');

    // 移除触发器后恢复，探针仍只跑 1 次且游标推进到未来。
    store.db.exec('DROP TRIGGER block_h06_cursor;');
    await waitFor(
      () => Date.parse(svc.repository.getWatch(wBlocked.id).nextDueAt ?? '') > Date.now(),
      '移除触发器后待结算游标自动推进',
    );
    assert.equal(probeCounts.get(wBlocked.id), 1, '恢复落库不得重跑探针');
  }

  // H08：仅让 nextWatchDueAt 持续抛错 -> 退避严格 60 -> 120 -> 240 -> 240ms，恢复归零，关闭不再重排。
  {
    const home = makeTempDir();
    const store = new Store(home);
    const errors = [];
    let svc;
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    svc = new PersonalAssistantService({
      store,
      schedulerRetryBaseMs: 60,
      schedulerRetryMaxMs: 240,
      onSchedulerError: event => errors.push(event),
    });
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 10 });
    const origNext = svc.repository.nextWatchDueAt.bind(svc.repository);
    let failReschedule = true;
    svc.repository.nextWatchDueAt = () => {
      if (failReschedule) throw new Error('模拟 nextWatchDueAt 失败');
      return origNext();
    };

    await svc.start();
    await waitFor(() => errors.length >= 4, '连续 4 次重排异常退避');
    assert.deepEqual(errors.slice(0, 4).map(e => e.backoffMs), [60, 120, 240, 240]);
    assert.deepEqual(errors.slice(0, 4).map(e => e.consecutiveFailures), [1, 2, 3, 4]);

    failReschedule = false;
    svc.reschedule();
    await svc.start();
    assert.equal(svc.getSchedulerStatus().consecutiveFailures, 0, '恢复成功后连续失败计数应归零');

    await svc.close();
    assert.equal(svc.getSchedulerStatus().timerArmed, false);
  }
});

test('I01 & I02 & I08：旧库双记录重放与直接确认单事务收敛；原始请求独立于授权与覆写；仅建待办区分 created/started', async t => {
  const { createHash } = await import('node:crypto');
  const home = makeTempDir();
  const wsARoot = makeTempDir();
  const wsBRoot = makeTempDir();
  let store = new Store(home);
  let assistant;
  t.after(async () => {
    await assistant?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    for (const d of [home, wsARoot, wsBRoot]) removeTempDir(d);
  });

  const wsA = store.createWorkspace({ name: 'IAlpha', kind: 'coding', rootPath: wsARoot });
  const wsB = store.createWorkspace({ name: 'IBeta', kind: 'coding', rootPath: wsBRoot });
  assistant = new PersonalAssistantService({ store });
  let tools = new AssistantToolController(() => assistant);
  const homeTopic = assistant.ensureHomeTopic();

  const stableDigest = (value) => {
    const normalize = (v) => {
      if (Array.isArray(v)) return v.map(normalize);
      if (v && typeof v === 'object') {
        return Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, val]) => [k, normalize(val)]));
      }
      return v;
    };
    return createHash('sha256').update(JSON.stringify(normalize(value))).digest('hex').slice(0, 24);
  };
  const insertLegacyPair = (turnId, title, desc, wsId, alsoSecondTask = false) => {
    const digest = stableDigest({
      topicId: homeTopic.sessionId,
      workspaceId: wsId,
      title,
      harnessId: null,
      providerId: null,
      modelId: null,
      modelSource: null,
      reasoning: null,
      description: desc,
    });
    const confirmKey = `proj:${turnId}:confirm:${digest}`;
    const directKey = `proj:${turnId}:direct:${digest}`;
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
    const confirmId = `draft-legacy-c-${turnId}`;
    const directId = `draft-legacy-d-${turnId}`;
    const taskId = `task-legacy-${turnId}`;
    const runId = `run-legacy-${turnId}`;
    const outboxId = `outbox-legacy-${turnId}`;
    store.run(
      `INSERT INTO assistant_action_drafts(
        id, topic_id, origin_message_id, workspace_id, draft_kind, title, summary,
        payload_json, request_fingerprint, status, revision, idempotency_key, expires_at, created_at
      ) VALUES (?, ?, NULL, ?, 'project_task', ?, ?, ?, NULL, 'pending', 1, ?, ?, ?)`,
      confirmId, homeTopic.sessionId, wsId, title, '旧版只读待确认',
      JSON.stringify({ description: desc }), confirmKey, expiresAt, nowIso,
    );
    store.run(
      `INSERT INTO project_tasks(
        id, workspace_id, title, description, priority, status, assignee_kind, assignee_id,
        active_run_id, linked_session_id, acceptance_criteria_json, source_kind, source_ref,
        dedupe_key, revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'normal', 'queued', 'agent', 'creaone-native', ?, NULL, '[]', 'assistant', ?, ?, 1, ?, ?)`,
      taskId, wsId, title, desc, runId, directId, directKey, nowIso, nowIso,
    );
    store.run(
      `INSERT INTO execution_runs(
        id, task_id, watch_id, trigger, job_kind, idempotency_key,
        assignment_revision, config_snapshot_json, workspace_id, session_id,
        status, notify_state, created_at, updated_at
      ) VALUES (?, ?, NULL, 'assistant', 'general', ?, 1, '{}', ?, NULL, 'pending', 'pending', ?, ?)`,
      runId, taskId, directKey, wsId, nowIso, nowIso,
    );
    store.run(
      `INSERT INTO execution_outbox(
        id, run_id, request_id, delivery_kind, payload_json, state, attempts, created_at, updated_at
      ) VALUES (?, ?, ?, 'execution', '{}', 'pending', 0, ?, ?)`,
      outboxId, runId, `exec:${directKey}`, nowIso, nowIso,
    );
    store.run(
      `INSERT INTO assistant_action_drafts(
        id, topic_id, origin_message_id, workspace_id, draft_kind, title, summary,
        payload_json, request_fingerprint, status, revision, idempotency_key,
        result_entity_kind, result_entity_id, execution_run_id, outbox_id, expires_at, created_at, resolved_at
      ) VALUES (?, ?, NULL, ?, 'project_task', ?, ?, ?, NULL, 'confirmed', 2, ?, 'project_task', ?, ?, ?, ?, ?, ?)`,
      directId, homeTopic.sessionId, wsId, title, desc,
      JSON.stringify({ description: desc, directExecute: true, autoStart: true }),
      directKey, taskId, runId, outboxId, expiresAt, nowIso, nowIso,
    );
    if (alsoSecondTask) {
      const reqKey = `proj:${turnId}:req:${digest}`;
      const task2Id = `task-legacy-2-${turnId}`;
      store.run(
        `INSERT INTO project_tasks(
          id, workspace_id, title, description, priority, status, assignee_kind, assignee_id,
          active_run_id, linked_session_id, acceptance_criteria_json, source_kind, source_ref,
          dedupe_key, revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'normal', 'todo', 'agent', 'creaone-native', NULL, NULL, '[]', 'assistant', ?, ?, 1, ?, ?)`,
        task2Id, wsId, title, desc, `draft-legacy-r-${turnId}`, reqKey, nowIso, nowIso,
      );
      store.run(
        `INSERT INTO assistant_action_drafts(
          id, topic_id, origin_message_id, workspace_id, draft_kind, title, summary,
          payload_json, request_fingerprint, status, revision, idempotency_key,
          result_entity_kind, result_entity_id, expires_at, created_at, resolved_at
        ) VALUES (?, ?, NULL, ?, 'project_task', ?, ?, ?, NULL, 'confirmed', 2, ?, 'project_task', ?, ?, ?, ?)`,
        `draft-legacy-r-${turnId}`, homeTopic.sessionId, wsId, title, desc,
        JSON.stringify({ description: desc }), reqKey, task2Id, expiresAt, nowIso, nowIso,
      );
    }
    return { confirmId, directId, taskId, runId, outboxId };
  };

  // I01-1：旧库双记录（confirm pending + direct confirmed）重启后重放，必须返回唯一 taskId 并收敛旧待确认卡为 cancelled。
  assistant.updateProfile({ authorizedWorkspaceIds: [wsA.id], permissionCap: 'standard' });
  const pair1 = insertLegacyPair('i01-replay', '旧库双记录重放', '跑检查', wsA.id);
  await assistant.close();
  store.close();
  store = new Store(home);
  assistant = new PersonalAssistantService({ store });
  tools = new AssistantToolController(() => assistant);
  const replay1 = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'i01-replay' },
    { title: '旧库双记录重放', workspaceId: wsA.id, description: '跑检查' },
  );
  assert.equal(replay1.status, 'started');
  assert.equal(replay1.duplicate, true);
  assert.equal(replay1.taskId, pair1.taskId);
  assert.equal(assistant.repository.getDraft(pair1.confirmId).status, 'cancelled', '等价旧待确认卡必须自动收敛取消');
  assert.equal(store.get('SELECT count(*) AS n FROM project_tasks WHERE title=?', '旧库双记录重放').n, 1);

  // I01-2：不重放，用户直接点击旧待确认卡（含连续双击），必须复用唯一已有任务且绝不创建第二条运行。
  const pair2 = insertLegacyPair('i01-click', '旧库直接确认', '跑部署', wsA.id);
  const cClick1 = assistant.confirmDraft(pair2.confirmId, { expectedRevision: 1, workspaceId: wsA.id });
  const cClick2 = assistant.confirmDraft(pair2.confirmId, { expectedRevision: 1, workspaceId: wsA.id });
  assert.equal(cClick1.duplicate, true);
  assert.equal(cClick1.taskId, pair2.taskId);
  assert.equal(cClick2.taskId, pair2.taskId);
  assert.equal(assistant.repository.getDraft(pair2.confirmId).status, 'cancelled');
  assert.equal(store.get('SELECT count(*) AS n FROM project_tasks WHERE title=?', '旧库直接确认').n, 1);
  assert.equal(store.get('SELECT count(*) AS n FROM execution_runs WHERE task_id=?', pair2.taskId).n, 1);
  assert.equal(store.get('SELECT count(*) AS n FROM execution_outbox WHERE run_id=?', pair2.runId).n, 1);

  // I01-3：旧库已存在多份不同任务结果，重放与确认均必须报 40901 转人工核对。
  const pairConflict = insertLegacyPair('i01-multi', '多结果冲突', '核对', wsA.id, true);
  assert.throws(
    () => tools.requestProjectTask(
      { sessionId: homeTopic.sessionId, turnId: 'i01-multi' },
      { title: '多结果冲突', workspaceId: wsA.id, description: '核对' },
    ),
    err => err.code === 40901,
  );
  assert.throws(
    () => assistant.confirmDraft(pairConflict.confirmId, { expectedRevision: 1, workspaceId: wsA.id }),
    err => err.code === 40901,
  );

  // I02-1：A、B 均未授权时，同显式键指定 A 与指定 B 不得复用，授权 A 并确认后原始 A 可重放而指定 B 报 40901。
  assistant.updateProfile({ authorizedWorkspaceIds: [], permissionCap: 'standard' });
  const unauthA = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'i02-ws' },
    { title: '跨未授权项目', workspaceId: wsA.id, description: '检查', idempotencyKey: 'i02-explicit-ws' },
  );
  assert.equal(unauthA.status, 'awaiting_confirmation');
  assert.throws(
    () => tools.requestProjectTask(
      { sessionId: homeTopic.sessionId, turnId: 'i02-ws' },
      { title: '跨未授权项目', workspaceId: wsB.id, description: '检查', idempotencyKey: 'i02-explicit-ws' },
    ),
    err => err.code === 40901,
  );
  assistant.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id], permissionCap: 'standard' });
  const confirmedA = assistant.confirmDraft(unauthA.draft.id, {
    expectedRevision: unauthA.draft.revision,
    workspaceId: wsA.id,
    payloadOverride: { description: '确认后修改的正文' },
  });
  const replayOrigA = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'i02-ws' },
    { title: '跨未授权项目', workspaceId: wsA.id, description: '检查', idempotencyKey: 'i02-explicit-ws' },
  );
  assert.equal(replayOrigA.status, 'started');
  assert.equal(replayOrigA.taskId, confirmedA.taskId);
  assert.throws(
    () => tools.requestProjectTask(
      { sessionId: homeTopic.sessionId, turnId: 'i02-ws' },
      { title: '跨未授权项目', workspaceId: wsB.id, description: '检查', idempotencyKey: 'i02-explicit-ws' },
    ),
    err => err.code === 40901,
  );
  assert.throws(
    () => tools.requestProjectTask(
      { sessionId: homeTopic.sessionId, turnId: 'i02-ws' },
      { title: '跨未授权项目', workspaceId: wsA.id, description: '确认后修改的正文', idempotencyKey: 'i02-explicit-ws' },
    ),
    err => err.code === 40901,
  );

  // I02-2：默认键在未授权 -> 授权 A -> 确认后重放不误报 40901。
  assistant.updateProfile({ authorizedWorkspaceIds: [], permissionCap: 'standard' });
  const defUnauth = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'i02-default' },
    { title: '默认键跨授权', workspaceId: wsA.id, description: '默认正文' },
  );
  assistant.updateProfile({ authorizedWorkspaceIds: [wsA.id], permissionCap: 'standard' });
  const defConfirmed = assistant.confirmDraft(defUnauth.draft.id, { expectedRevision: defUnauth.draft.revision, workspaceId: wsA.id });
  const defReplay = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'i02-default' },
    { title: '默认键跨授权', workspaceId: wsA.id, description: '默认正文' },
  );
  assert.equal(defReplay.status, 'started');
  assert.equal(defReplay.taskId, defConfirmed.taskId);

  // I08：autoStart=false 确认后重放必须返回 created 且无 runId；手动启动运行后重放返回 started 且含 runId。
  const todoDraft = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'i08-turn' },
    { title: '仅建待办', description: '稍后手动启动', idempotencyKey: 'i08-todo' },
  );
  const todoConfirmed = assistant.confirmDraft(todoDraft.draft.id, {
    expectedRevision: todoDraft.draft.revision,
    workspaceId: wsA.id,
    payloadOverride: { autoStart: false },
  });
  assert.equal(todoConfirmed.runId, undefined);
  const replayCreated = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'i08-turn' },
    { title: '仅建待办', description: '稍后手动启动', idempotencyKey: 'i08-todo' },
  );
  assert.equal(replayCreated.status, 'created');
  assert.equal(replayCreated.taskId, todoConfirmed.taskId);
  assert.equal(replayCreated.runId, undefined);
  store.run(
    `INSERT INTO execution_runs(
      id, task_id, watch_id, trigger, job_kind, idempotency_key,
      assignment_revision, config_snapshot_json, workspace_id, session_id,
      status, notify_state, created_at, updated_at
    ) VALUES ('run-i08-manual', ?, NULL, 'task', 'general', 'i08-manual-key', 2, '{}', ?, NULL, 'running', 'pending', ?, ?)`,
    todoConfirmed.taskId, wsA.id, new Date().toISOString(), new Date().toISOString(),
  );
  const replayStarted = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'i08-turn' },
    { title: '仅建待办', description: '稍后手动启动', idempotencyKey: 'i08-todo' },
  );
  assert.equal(replayStarted.status, 'started');
  assert.equal(replayStarted.runId, 'run-i08-manual');
});

test('I03 & I04 & I05：出队预检停止释放会话且不阻塞普通消息；入队回执失败去重补齐；转派失败不恢复虚假排队态', async t => {
  const { execFileSync } = await import('node:child_process');
  const { writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');
  const { HarnessRegistry } = await import('../src/runtime/harnesses/registry.ts');
  const { NativeAdapter } = await import('../src/runtime/harnesses/native-adapter.ts');
  const { GitCheckpoints } = await import('../src/storage/git-checkpoints.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const { PermissionGate } = await import('../src/runtime/permission-gate.ts');
  const { DatabaseWriter } = await import('../src/storage/database-writer.ts');
  const { TaskResultTracker } = await import('../src/runtime/activity-results.ts');

  const home = makeTempDir();
  const repoDir = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  const writer = new DatabaseWriter(home);
  let assistant;
  let pc;
  let router;
  let releasePause;
  let pauseEnteredResolve;
  let pauseEntered = new Promise(resolve => { pauseEnteredResolve = resolve; });
  let pauseGate = new Promise(resolve => { releasePause = resolve; });
  const resetPause = () => {
    pauseEntered = new Promise(resolve => { pauseEnteredResolve = resolve; });
    pauseGate = new Promise(resolve => { releasePause = resolve; });
  };
  t.after(async () => {
    releasePause?.();
    ac.abort();
    pc?.dispose();
    await assistant?.close();
    try { await router?.close(); } finally { await writer.close(); }
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(repoDir);
  });

  writeFileSync(join(repoDir, 'app.ts'), 'export const ok = true;\n');
  execFileSync('git', ['-C', repoDir, 'init', '-q']);
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, '-c', 'user.name=T', '-c', 'user.email=t@t.local', 'commit', '-qm', 'init']);

  const ws = store.createWorkspace({ name: 'IRepo', kind: 'coding', rootPath: repoDir });
  const adapterCalls = [];
  let resolveMode = 'ok';
  const tracker = new TaskResultTracker();
  const fakeNativeLoop = { isActive: () => false, run: () => {}, close: async () => {} };
  const fakeNativeSelect = () => ({ id: 'm1', provider: { id: 'p1', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', models: ['m1'] } });
  const nativeAdapter = new NativeAdapter(fakeNativeLoop, store, { select: fakeNativeSelect });
  const fakeExternalAdapter = {
    id: 'codex',
    kind: 'cli',
    label: 'Mock Codex I',
    capabilities: { canBeMaster: true, supportsSteering: false },
    probe: async () => ({ available: true, version: '1.0.0' }),
    run: async (req, callbacks) => {
      adapterCalls.push({ sessionId: req.sessionId, turnId: req.turnId, content: req.input.content });
      callbacks?.delivered?.();
      callbacks?.emit?.('text_delta', { delta: 'done' });
    },
  };
  const registry = new HarnessRegistry([nativeAdapter, fakeExternalAdapter], () => ({}));
  registry.resolveExecutableAsync = async () => {
    if (resolveMode === 'pause') {
      resolveMode = 'ok';
      pauseEnteredResolve();
      await pauseGate;
      return process.execPath;
    }
    return process.execPath;
  };
  const publish = (type, data) => {
    const sig = tracker.accept(type, data);
    if (pc) pc.observeEvent(type, data, { authoritative: true, taskResult: sig });
  };
  router = new SessionRouter({
    store, writer, native: nativeAdapter, registry,
    checkpoints: new GitCheckpoints(store, home),
    snapshots: new Snapshots(store, home),
    gate: new PermissionGate(store, () => {}),
    publish,
  });
  const queues = new MessageQueues({
    store, agent: router, publish, hasPending: () => false, acceptsInstruction: () => false,
    isBusy: id => router.isActive(id), checkAvailable: () => {}, startWorkflow: async () => {},
    startDag: async () => {}, editDagPrompt: () => {}, cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: (runId, reason) => pc?.cancelQueuedExecutionRun(runId, reason),
  });
  assistant = new PersonalAssistantService({ store, signal: ac.signal });
  pc = new ProjectControlService({
    home, store, writer, agent: router, queues, registry, assistant,
    recoveryBackoffBaseMs: 25,
    publish, isBusy: id => router.isActive(id), signal: ac.signal,
  });
  const homeTopic = assistant.ensureHomeTopic();
  assistant.updateProfile({ authorizedWorkspaceIds: [ws.id], permissionCap: 'standard', defaultHarnessId: 'codex' });

  // I03：出队异步预检挂起期间调用 cancelTask（保持解析器不放行）-> 会话与启动锁立刻释放，普通消息立即可执行。
  const sharedI03 = store.createSession({ workspaceId: ws.id, title: 'I03队列会话', harnessId: 'codex', permissionMode: 'standard' });
  const tI03 = await pc.createTask({ workspaceId: ws.id, title: 'I03 出队停止', description: 'queue-preflight' });
  const origIsActive = router.isActive.bind(router);
  let forceBusy = true;
  router.isActive = id => (id === sharedI03.id && forceBusy ? true : origIsActive(id));
  await pc.assignTask(tI03.id, {
    expectedRevision: tI03.revision,
    requestId: 'i03-assign',
    assigneeKind: 'agent',
    assigneeId: 'codex',
    linkedSessionId: sharedI03.id,
  });
  queues.add(sharedI03.id, { content: '后续普通消息', harnessId: 'codex' });
  forceBusy = false;
  resolveMode = 'pause';
  queues.advance(sharedI03.id, true);
  await pauseEntered;
  const tBeforeStop = pc.repository.task(tI03.id);
  await pc.cancelTask(tI03.id, tBeforeStop.revision, '出队预检停止');
  // 此时刻意不调用 releasePause()，验证无需等待旧解析器即可彻底释放会话并自动推进后续普通消息。
  assert.equal(queues.get(sharedI03.id).paused, null, '取消出队预检任务不得暂停队列');
  assert.equal(adapterCalls.filter(c => c.content.includes('I03 出队停止')).length, 0, '被取消的出队任务不得进入适配器');
  const i03Deadline = Date.now() + 1500;
  while (Date.now() < i03Deadline && !adapterCalls.some(c => c.content.includes('后续普通消息'))) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(adapterCalls.some(c => c.content.includes('后续普通消息')), '取消后无需放行旧解析器，后续普通消息必须能直接执行');
  const i03IdleDeadline = Date.now() + 1000;
  while (Date.now() < i03IdleDeadline && (router.isActive(sharedI03.id) || queues.isStarting(sharedI03.id))) {
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.equal(router.isActive(sharedI03.id), false, '普通消息完成后路由必须空闲');
  assert.equal(queues.isStarting(sharedI03.id), false, '普通消息完成后队列启动锁必须释放');
  releasePause();

  // I04：真实队列入队成功后「finishOutbox 提交前失败 + 紧接着读 outbox 失败」-> 退避恢复仅 1 条队列项，后续普通消息不阻塞。
  const sharedI04 = store.createSession({ workspaceId: ws.id, title: 'I04入队去重', harnessId: 'codex', permissionMode: 'standard' });
  const tI04 = await pc.createTask({ workspaceId: ws.id, title: 'I04 回执与读取双故障', description: 'queue-dedupe' });
  const origWriterRun = writer.run.bind(writer);
  const origOutbox = pc.repository.outbox.bind(pc.repository);
  let failFinishRemaining = 3;
  let failReadAfterFinish = false;
  let failReadTriggered = false;
  let i04RunId = '';
  let i04OutboxId = '';
  forceBusy = true;
  router.isActive = id => (id === sharedI04.id && forceBusy ? true : origIsActive(id));
  writer.run = async (op) => {
    if (failFinishRemaining > 0 && op?.type === 'finishOutbox' && op?.receipt?.mode === 'queued' && op?.run?.sessionId === sharedI04.id) {
      if (failFinishRemaining === 3) failReadAfterFinish = true;
      failFinishRemaining -= 1;
      throw new Error('模拟入队后回执提交前失败');
    }
    return origWriterRun(op);
  };
  pc.repository.outbox = (id) => {
    if (failReadAfterFinish && id === i04OutboxId) {
      failReadAfterFinish = false;
      failReadTriggered = true;
      throw new Error('模拟紧接着读取 outbox 失败');
    }
    return origOutbox(id);
  };
  const cI04 = assistant.createProjectTaskDirect({
    workspaceId: ws.id, topicId: homeTopic.sessionId, title: tI04.title, description: 'queue-dedupe',
    autoStart: false, idempotencyKey: 'i04-direct',
  });
  const tI04Rec = pc.repository.task(cI04.taskId);
  await pc.write({
    type: 'createExecution',
    run: pc.buildRun({
      task: tI04Rec, session: sharedI04, harnessId: 'codex', trigger: 'task', jobKind: 'general',
      requestId: 'i04-assign-req', config: { assigneeKind: 'agent', assigneeId: 'codex', harnessId: 'codex' },
    }),
    outboxRequestId: 'i04-assign-req',
    payload: { prompt: 'I04 任务正文', harnessId: 'codex', workspaceId: ws.id, taskId: tI04Rec.id },
    expectedTaskRevision: tI04Rec.revision,
    taskStatus: 'queued',
    linkedSessionId: sharedI04.id,
  });
  i04RunId = pc.repository.taskDetail(tI04Rec.id).runs[0].id;
  i04OutboxId = pc.repository.pendingOutboxByRun(i04RunId).id;
  await pc.deliverPending();
  const i04Deadline = Date.now() + 3000;
  while (Date.now() < i04Deadline && store.get('SELECT state FROM execution_outbox WHERE id=?', i04OutboxId).state !== 'dispatched') {
    await new Promise(resolve => setTimeout(resolve, 25));
    await pc.deliverPending();
  }
  writer.run = origWriterRun;
  pc.repository.outbox = origOutbox;
  assert.equal(failFinishRemaining, 0, '必须真实命中入队回执失败并进入退避恢复');
  assert.equal(failReadTriggered, true, '必须真实命中入队回执失败后紧接着读取 outbox 失败');
  const qItems = queues.get(sharedI04.id).items.filter(it => it.kind === 'message' && it.executionRunId === i04RunId);
  assert.equal(qItems.length, 1, '退避恢复后同一运行在队列中只能有一条消息');
  assert.equal(store.get('SELECT state FROM execution_outbox WHERE id=?', i04OutboxId).state, 'dispatched');

  // I05：旧预检退出后 finishReassign 提交前失败一次 -> 任务收敛为 failed 且 activeRunId 为 null，绝不恢复为虚假 queued。
  resetPause();
  resolveMode = 'pause';
  const cI05 = assistant.createProjectTaskDirect({
    workspaceId: ws.id, topicId: homeTopic.sessionId, title: 'I05 转派失败', description: 'reassign-fail',
    harnessId: 'codex', idempotencyKey: 'i05-reassign-fail',
  });
  const dI05 = pc.deliverPending();
  await pauseEntered;
  let failFinishReassignOnce = true;
  writer.run = async (op) => {
    if (failFinishReassignOnce && op?.type === 'finishReassign') {
      failFinishReassignOnce = false;
      throw new Error('模拟 finishReassign 提交前失败');
    }
    return origWriterRun(op);
  };
  const taskI05Before = pc.repository.task(cI05.taskId);
  await assert.rejects(
    () => pc.reassignTask(cI05.taskId, {
      expectedRevision: taskI05Before.revision,
      requestId: 'i05-reassign-req',
      assigneeKind: 'agent',
      assigneeId: 'codex',
    }),
    /模拟 finishReassign 提交前失败/,
  );
  writer.run = origWriterRun;
  releasePause();
  await dI05;
  const taskI05After = pc.repository.task(cI05.taskId);
  const oldRunI05After = pc.repository.run(cI05.runId);
  assert.equal(oldRunI05After.status, 'cancelled');
  assert.equal(taskI05After.status, 'failed', '转派提交失败且旧执行已退出时不得恢复虚假 queued');
  assert.equal(taskI05After.activeRunId, null, 'activeRunId 不得指向已取消旧运行');
  // 重启兜底清理悬挂 active_run_id
  store.run("UPDATE project_tasks SET status='queued', active_run_id=? WHERE id=?", oldRunI05After.id, taskI05After.id);
  await pc.write({ type: 'reconcileAfterRestart' });
  assert.equal(pc.repository.task(cI05.taskId).activeRunId, null, '重启恢复必须清理指向终态的悬挂 active_run_id');
  router.isActive = origIsActive;
});

test('I06 & I07：守望跨截止时间恢复只停用不发通知；用量失败与重启恢复均不重跑探针且不丢短暂命中', async t => {
  // 场景 1（I06）：截止前 1 分钟命中但游标写失败 -> 推进到恰好截止/截止后恢复 -> 只停用、零通知、零话题消息。
  {
    const home = makeTempDir();
    const store = new Store(home);
    let nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    let probeCalls = 0;
    let svc;
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    svc = new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      probeRunner: async () => {
        probeCalls += 1;
        return { status: 'anomaly', matched: true, anomaly: true, summary: '短暂命中' };
      },
    });
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 5 });
    const w = svc.createWatch({
      kind: 'watch', title: 'I06 截止重检', prompt: 'p',
      originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 1 },
      stopPolicy: 'until_at',
      watchCondition: { probeType: 'file_exists', path: 'a', untilAt: '2026-12-29T10:01:00.000Z' },
      idempotencyKey: 'i06-until',
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', '2026-12-29T10:00:00.000Z', w.id);
    store.db.exec(`
      CREATE TRIGGER block_i06_cursor BEFORE UPDATE OF next_due_at ON assistant_watches
      WHEN OLD.id = '${w.id}'
      BEGIN SELECT RAISE(ABORT, 'disk full'); END;
    `);
    await assert.rejects(() => svc.tickWatches(), /disk full/);
    assert.equal(probeCalls, 1);

    store.db.exec('DROP TRIGGER block_i06_cursor;');
    nowMs = Date.parse('2026-12-29T10:01:00.000Z'); // 恰好截止
    await svc.tickWatches();
    assert.equal(probeCalls, 1, '恢复结算不得重跑探针');
    assert.equal(svc.repository.getWatch(w.id).enabled, false, '到期后必须停用');
    assert.equal(store.get("SELECT count(*) AS n FROM execution_outbox WHERE delivery_kind='notification'").n, 0, '跨过截止不得发通知');
  }

  // 场景 2（I07-1）：仅 recordUsageTurn 写入失败后恢复 -> 探针严格只调用 1 次、用量严格 1 次。
  {
    const home = makeTempDir();
    const store = new Store(home);
    let probeCalls = 0;
    let svc;
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    svc = new PersonalAssistantService({
      store,
      probeRunner: async () => {
        probeCalls += 1;
        return { status: 'normal', matched: false, anomaly: false, summary: '正常' };
      },
    });
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 2 });
    const w = svc.createWatch({
      kind: 'watch', title: 'I07 用量写失败', prompt: 'p',
      originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 },
      watchCondition: { probeType: 'file_exists', path: 'u' },
      idempotencyKey: 'i07-usage',
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(Date.now() - 1000).toISOString(), w.id);
    store.db.exec(`
      CREATE TRIGGER block_i07_usage BEFORE INSERT ON assistant_usage_turns
      BEGIN SELECT RAISE(ABORT, 'usage disk full'); END;
    `);
    await assert.rejects(() => svc.tickWatches(), /usage disk full/);
    assert.equal(probeCalls, 1);

    store.db.exec('DROP TRIGGER block_i07_usage;');
    await svc.tickWatches();
    assert.equal(probeCalls, 1, '用量写入恢复后严禁重复调用探针');
    assert.equal(store.get('SELECT count(*) AS n FROM assistant_usage_turns').n, 1);
  }

  // 场景 3（I07-2）：首次短暂命中后游标写失败 -> 关闭重开数据库且条件已消失 -> 补发首次命中通知且探针只调 1 次。
  {
    const home = makeTempDir();
    let store = new Store(home);
    let probeCalls = 0;
    let conditionPresent = true;
    let svc;
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    const makeSvc = (s) => new PersonalAssistantService({
      store: s,
      probeRunner: async () => {
        probeCalls += 1;
        return conditionPresent
          ? { status: 'anomaly', matched: true, anomaly: true, summary: '短暂出现的异常' }
          : { status: 'normal', matched: false, anomaly: false, summary: '已恢复正常' };
      },
    });
    svc = makeSvc(store);
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 5 });
    const w = svc.createWatch({
      kind: 'watch', title: 'I07 重启续结算', prompt: 'p',
      originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 },
      watchCondition: { probeType: 'file_exists', path: 'once' },
      idempotencyKey: 'i07-restart',
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(Date.now() - 1000).toISOString(), w.id);
    store.db.exec(`
      CREATE TRIGGER block_i07_cursor BEFORE UPDATE OF next_due_at ON assistant_watches
      WHEN OLD.id = '${w.id}'
      BEGIN SELECT RAISE(ABORT, 'cursor disk full'); END;
    `);
    await assert.rejects(() => svc.tickWatches(), /cursor disk full/);
    assert.equal(probeCalls, 1);

    // 模拟重启且条件已消失
    await svc.close();
    store.db.exec('DROP TRIGGER block_i07_cursor;');
    store.close();
    conditionPresent = false;
    store = new Store(home);
    svc = makeSvc(store);
    await svc.tickWatches();
    assert.equal(probeCalls, 1, '重启恢复必须复用持久化评估结果，不得重跑探针');
    assert.equal(store.get('SELECT count(*) AS n FROM assistant_usage_turns').n, 1);
    const notifications = store.all("SELECT payload_json FROM execution_outbox WHERE delivery_kind='notification'");
    assert.equal(notifications.length, 1, '重启后不得丢失首次短暂命中的通知');
    assert.match(String(notifications[0].payload_json), /短暂出现的异常/);
  }
});

test('J01 & J03：旧库未授权 confirm(NULL) 与授权 direct(A) 同摘要双记录单事务收敛；新库同轮同名跨项目与跨正文严禁误合并', async t => {
  const { computeProjectTaskAutoDigest } = await import('../src/storage/personal-assistant-repository.ts');
  const home = makeTempDir();
  const wsARoot = makeTempDir();
  const wsBRoot = makeTempDir();
  let store = new Store(home);
  let assistant;
  t.after(async () => {
    await assistant?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    for (const d of [home, wsARoot, wsBRoot]) removeTempDir(d);
  });

  const wsA = store.createWorkspace({ name: 'JAlpha', kind: 'coding', rootPath: wsARoot });
  const wsB = store.createWorkspace({ name: 'JBeta', kind: 'coding', rootPath: wsBRoot });
  assistant = new PersonalAssistantService({ store });
  let tools = new AssistantToolController(() => assistant);
  const homeTopic = assistant.ensureHomeTopic();

  // 构造旧库样本：未授权 A 发起生成 confirm:<D(A)> (workspace_id=NULL, 无 _originWorkspaceId)
  // 随后授权 A 再次发起生成 direct:<D(A)> (workspace_id=A, confirmed)
  const insertUnauthLegacyPair = (turnId, title, desc, wsId) => {
    const digest = computeProjectTaskAutoDigest({
      topicId: homeTopic.sessionId,
      workspaceId: wsId,
      title,
      harnessId: null,
      providerId: null,
      modelId: null,
      modelSource: null,
      reasoning: null,
      description: desc,
    });
    const confirmKey = `proj:${turnId}:confirm:${digest}`;
    const directKey = `proj:${turnId}:direct:${digest}`;
    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
    const confirmId = `draft-j01-c-${turnId}`;
    const directId = `draft-j01-d-${turnId}`;
    const taskId = `task-j01-${turnId}`;
    const runId = `run-j01-${turnId}`;
    const outboxId = `outbox-j01-${turnId}`;
    store.run(
      `INSERT INTO assistant_action_drafts(
        id, topic_id, origin_message_id, workspace_id, draft_kind, title, summary,
        payload_json, request_fingerprint, status, revision, idempotency_key, expires_at, created_at
      ) VALUES (?, ?, NULL, NULL, 'project_task', ?, ?, ?, NULL, 'pending', 1, ?, ?, ?)`,
      confirmId, homeTopic.sessionId, title, '目标项目未获授权，请先核对授权范围',
      JSON.stringify({ description: desc }), confirmKey, expiresAt, nowIso,
    );
    store.run(
      `INSERT INTO project_tasks(
        id, workspace_id, title, description, priority, status, assignee_kind, assignee_id,
        active_run_id, linked_session_id, acceptance_criteria_json, source_kind, source_ref,
        dedupe_key, revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'normal', 'queued', 'agent', 'creaone-native', ?, NULL, '[]', 'assistant', ?, ?, 1, ?, ?)`,
      taskId, wsId, title, desc, runId, directId, directKey, nowIso, nowIso,
    );
    store.run(
      `INSERT INTO execution_runs(
        id, task_id, watch_id, trigger, job_kind, idempotency_key,
        assignment_revision, config_snapshot_json, workspace_id, session_id,
        status, notify_state, created_at, updated_at
      ) VALUES (?, ?, NULL, 'assistant', 'general', ?, 1, '{}', ?, NULL, 'pending', 'pending', ?, ?)`,
      runId, taskId, directKey, wsId, nowIso, nowIso,
    );
    store.run(
      `INSERT INTO execution_outbox(
        id, run_id, request_id, delivery_kind, payload_json, state, attempts, created_at, updated_at
      ) VALUES (?, ?, ?, 'execution', '{}', 'pending', 0, ?, ?)`,
      outboxId, runId, `exec:${directKey}`, nowIso, nowIso,
    );
    store.run(
      `INSERT INTO assistant_action_drafts(
        id, topic_id, origin_message_id, workspace_id, draft_kind, title, summary,
        payload_json, request_fingerprint, status, revision, idempotency_key,
        result_entity_kind, result_entity_id, execution_run_id, outbox_id, expires_at, created_at, resolved_at
      ) VALUES (?, ?, NULL, ?, 'project_task', ?, ?, ?, NULL, 'confirmed', 2, ?, 'project_task', ?, ?, ?, ?, ?, ?)`,
      directId, homeTopic.sessionId, wsId, title, desc,
      JSON.stringify({ description: desc, directExecute: true, autoStart: true }),
      directKey, taskId, runId, outboxId, expiresAt, nowIso, nowIso,
    );
    return { confirmId, directId, taskId, runId, outboxId };
  };

  // J01-1：重放路径不再误报 40901，返回唯一 taskId 并收敛旧待确认卡。
  assistant.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id], permissionCap: 'standard' });
  const j01a = insertUnauthLegacyPair('j01-replay', '旧库未授权重放', '检查 A', wsA.id);
  await assistant.close();
  store.close();
  store = new Store(home);
  assistant = new PersonalAssistantService({ store });
  tools = new AssistantToolController(() => assistant);
  const rJ01a = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'j01-replay' },
    { title: '旧库未授权重放', workspaceId: wsA.id, description: '检查 A' },
  );
  assert.equal(rJ01a.status, 'started');
  assert.equal(rJ01a.duplicate, true);
  assert.equal(rJ01a.taskId, j01a.taskId);
  assert.equal(assistant.repository.getDraft(j01a.confirmId).status, 'cancelled');
  assert.equal(store.get('SELECT count(*) AS n FROM project_tasks WHERE title=?', '旧库未授权重放').n, 1);

  // J01-2：不重放直接点击旧待确认卡 + 双击，严格只复用唯一任务与唯一运行。
  const j01b = insertUnauthLegacyPair('j01-direct-click', '旧库未授权直点', '部署 A', wsA.id);
  const dc1 = assistant.confirmDraft(j01b.confirmId, { expectedRevision: 1, workspaceId: wsA.id });
  const dc2 = assistant.confirmDraft(j01b.confirmId, { expectedRevision: 1, workspaceId: wsA.id });
  assert.equal(dc1.duplicate, true);
  assert.equal(dc1.taskId, j01b.taskId);
  assert.equal(dc2.taskId, j01b.taskId);
  assert.equal(assistant.repository.getDraft(j01b.confirmId).status, 'cancelled');
  assert.equal(store.get('SELECT count(*) AS n FROM project_tasks WHERE title=?', '旧库未授权直点').n, 1);
  assert.equal(store.get('SELECT count(*) AS n FROM execution_runs WHERE task_id=?', j01b.taskId).n, 1);
  assert.equal(store.get('SELECT count(*) AS n FROM execution_outbox WHERE run_id=?', j01b.runId).n, 1);

  // J03-1：新库同轮次同名请求：先明确指定 A、再未指定项目 -> 切标准分别确认 A 和 B，各自独立创建不误合并。
  assistant.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id], permissionCap: 'read_only' });
  const sExplicitA = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'j03-ws' },
    { title: '同轮同名', workspaceId: wsA.id, description: '正文' },
  );
  const sNoWs = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'j03-ws' },
    { title: '同轮同名', description: '正文' },
  );
  assert.notEqual(sExplicitA.draft.idempotencyKey, sNoWs.draft.idempotencyKey);
  assistant.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id], permissionCap: 'standard' });
  const cA = assistant.confirmDraft(sExplicitA.draft.id, { expectedRevision: sExplicitA.draft.revision, workspaceId: wsA.id });
  const cB = assistant.confirmDraft(sNoWs.draft.id, { expectedRevision: sNoWs.draft.revision, workspaceId: wsB.id });
  assert.equal(cB.duplicate, false, '未指定项目卡确认到 B 时严禁误合并到明确 A 的任务');
  assert.notEqual(cA.taskId, cB.taskId);
  assert.equal(assistant.repository.getDraft(sNoWs.draft.id).status, 'confirmed');
  const repA = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'j03-ws' },
    { title: '同轮同名', workspaceId: wsA.id, description: '正文' },
  );
  const repNoWs = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'j03-ws' },
    { title: '同轮同名', description: '正文' },
  );
  assert.equal(repA.taskId, cA.taskId);
  assert.equal(repNoWs.taskId, cB.taskId);

  // J03-2：同轮均未指定项目，第 1 张有独立正文、第 2 张仅标题 -> 反向确认也不得误合并。
  assistant.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id], permissionCap: 'read_only' });
  const dBody = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'j03-body' },
    { title: '同标题区分', description: '独立正文 X' },
  );
  const dTitleOnly = tools.requestProjectTask(
    { sessionId: homeTopic.sessionId, turnId: 'j03-body' },
    { title: '同标题区分', description: '' },
  );
  assistant.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id], permissionCap: 'standard' });
  const cTitle = assistant.confirmDraft(dTitleOnly.draft.id, { expectedRevision: dTitleOnly.draft.revision, workspaceId: wsB.id });
  const cBody = assistant.confirmDraft(dBody.draft.id, { expectedRevision: dBody.draft.revision, workspaceId: wsA.id });
  assert.equal(cBody.duplicate, false, '独立正文与仅标题两张卡严禁误合并');
  assert.notEqual(cTitle.taskId, cBody.taskId);
});

test('J02 & J06：复验入队回执未写即重启保留工作树并运行在目标 SHA；队列反复预检失败清内存且不卡普通消息', async t => {
  const { execFileSync } = await import('node:child_process');
  const { rmSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');
  const { HarnessRegistry } = await import('../src/runtime/harnesses/registry.ts');
  const { NativeAdapter } = await import('../src/runtime/harnesses/native-adapter.ts');
  const { GitCheckpoints } = await import('../src/storage/git-checkpoints.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const { PermissionGate } = await import('../src/runtime/permission-gate.ts');
  const { DatabaseWriter } = await import('../src/storage/database-writer.ts');
  const { TaskResultTracker } = await import('../src/runtime/activity-results.ts');

  const home = makeTempDir();
  const repoDir = makeTempDir();
  let ac = new AbortController();
  let store = new Store(home);
  let writer = new DatabaseWriter(home);
  let pc;
  let router;
  let queues;
  let assistant;
  t.after(async () => {
    ac.abort();
    pc?.dispose();
    await assistant?.close();
    try { await router?.close(); } finally { await writer.close(); }
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(repoDir);
  });

  writeFileSync(join(repoDir, 'v.txt'), 'commit-1\n');
  execFileSync('git', ['-C', repoDir, 'init', '-q']);
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, '-c', 'user.name=T', '-c', 'user.email=t@t.local', 'commit', '-qm', 'c1']);
  const commit1 = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  writeFileSync(join(repoDir, 'v.txt'), 'commit-2\n');
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, '-c', 'user.name=T', '-c', 'user.email=t@t.local', 'commit', '-qm', 'c2']);
  const commit2 = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  assert.notEqual(commit1, commit2);

  const ws = store.createWorkspace({ name: 'J02Repo', kind: 'coding', rootPath: repoDir });
  const adapterRuns = [];
  let resolveMode = 'ok';
  let forceBusy = false;
  let busySessionId = '';
  const tracker = new TaskResultTracker();
  const buildStack = () => {
    const fakeNativeLoop = { isActive: () => false, run: () => {}, close: async () => {} };
    const nativeAdapter = new NativeAdapter(fakeNativeLoop, store, {
      select: () => ({ id: 'm1', provider: { id: 'p1', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', models: ['m1'] } }),
    });
    const fakeExt = {
      id: 'codex',
      kind: 'cli',
      label: 'Mock Codex J',
      capabilities: { canBeMaster: true, supportsSteering: false },
      probe: async () => ({ available: true, version: '1.0.0' }),
      run: async (req, callbacks) => {
        const headSha = execFileSync('git', ['-C', req.cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
        adapterRuns.push({ sessionId: req.sessionId, cwd: req.cwd, headSha, content: req.input.content });
        callbacks?.delivered?.();
        callbacks?.emit?.('text_delta', { delta: 'verified' });
      },
    };
    const registry = new HarnessRegistry([nativeAdapter, fakeExt], () => ({}));
    registry.resolveExecutableAsync = async () => (resolveMode === 'missing' ? null : process.execPath);
    const publish = (type, data) => {
      const sig = tracker.accept(type, data);
      if (pc) pc.observeEvent(type, data, { authoritative: true, taskResult: sig });
    };
    router = new SessionRouter({
      store, writer, native: nativeAdapter, registry,
      checkpoints: new GitCheckpoints(store, home),
      snapshots: new Snapshots(store, home),
      gate: new PermissionGate(store, () => {}),
      publish,
    });
    queues = new MessageQueues({
      store, agent: router, publish, hasPending: () => false, acceptsInstruction: () => false,
      isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
      checkAvailable: () => {}, startWorkflow: async () => {}, startDag: async () => {},
      editDagPrompt: () => {}, cancelQueuedDag: () => {},
      cancelQueuedExecutionRun: (runId, reason) => pc?.cancelQueuedExecutionRun(runId, reason),
    });
    assistant = new PersonalAssistantService({ store, signal: ac.signal });
    pc = new ProjectControlService({
      home, store, writer, agent: router, queues, registry, assistant,
      publish,
      isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
      signal: ac.signal,
    });
  };
  buildStack();

  // J02：固定提交 commit1 复验 -> 入队后模拟 finishOutbox 未落库 -> 重启恢复保留工作树且实际运行在 commit1。
  const shared = store.createSession({ workspaceId: ws.id, title: 'J02复验会话', harnessId: 'codex', permissionMode: 'standard' });
  const task = await pc.createTask({ workspaceId: ws.id, title: 'J02 固定提交复验', description: 'check c1' });
  store.run("UPDATE project_tasks SET status='failed' WHERE id=?", task.id);
  const origWriterRun = writer.run.bind(writer);
  busySessionId = shared.id;
  forceBusy = true;
  writer.run = async (op) => {
    if (
      (op?.type === 'finishOutbox' && op?.receipt?.mode === 'queued')
      || op?.type === 'requeueDispatchingOutbox'
    ) {
      throw new Error('模拟重启前未写入回执');
    }
    return origWriterRun(op);
  };
  await pc.verifyTask(task.id, {
    expectedRevision: pc.repository.task(task.id).revision,
    requestId: 'j02-verify-1',
    targetSha: commit1,
    assigneeId: 'codex',
    linkedSessionId: shared.id,
  });
  writer.run = origWriterRun;
  const verifyRunBefore = pc.repository.taskDetail(task.id).runs[0];
  assert.ok(verifyRunBefore.worktreePath, '复验运行应已创建隔离工作树');
  assert.equal(store.get('SELECT state FROM execution_outbox WHERE run_id=?', verifyRunBefore.id).state, 'dispatching');

  // 模拟进程重启
  ac.abort();
  pc.dispose();
  await assistant.close();
  await router.close();
  await writer.close();
  store.close();
  ac = new AbortController();
  store = new Store(home);
  writer = new DatabaseWriter(home);
  forceBusy = false;
  buildStack();
  await pc.start();
  const verifyRunAfter = pc.repository.run(verifyRunBefore.id);
  assert.equal(verifyRunAfter.worktreePath, verifyRunBefore.worktreePath, '重启恢复不得清空已入队复验的工作树路径');
  assert.equal(store.get('SELECT state FROM execution_outbox WHERE run_id=?', verifyRunBefore.id).state, 'dispatched');
  queues.edit(shared.id, { op: 'resume', revision: queues.get(shared.id).revision });
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && adapterRuns.length === 0) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(adapterRuns.length, 1);
  assert.equal(adapterRuns[0].headSha, commit1, '复验必须运行在目标提交 commit1 而非主仓库 commit2');

  // J02 负向边界：若复验工作树目录缺失，出队必须阻断启动并暂停队列。
  const sharedMissing = store.createSession({ workspaceId: ws.id, title: 'J02缺失工作树', harnessId: 'codex', permissionMode: 'standard' });
  const task2 = await pc.createTask({ workspaceId: ws.id, title: 'J02 目录缺失保护', description: 'missing' });
  store.run("UPDATE project_tasks SET status='failed' WHERE id=?", task2.id);
  busySessionId = sharedMissing.id;
  forceBusy = true;
  await pc.verifyTask(task2.id, {
    expectedRevision: pc.repository.task(task2.id).revision,
    requestId: 'j02-verify-missing',
    targetSha: commit1,
    assigneeId: 'codex',
    linkedSessionId: sharedMissing.id,
  });
  const missingRun = pc.repository.taskDetail(task2.id).runs[0];
  rmSync(missingRun.worktreePath, { recursive: true, force: true });
  forceBusy = false;
  queues.advance(sharedMissing.id, true);
  assert.match(queues.get(sharedMissing.id).paused ?? '', /隔离工作树目录已(不存在|缺失)/);
  assert.equal(adapterRuns.length, 1, '工作树缺失时严禁回退主仓库执行');

  // J06：队列预检连续失败两次 -> 零内存残留 -> 取消队首后普通消息自动解除错误暂停并执行。
  const sharedJ06 = store.createSession({ workspaceId: ws.id, title: 'J06预检清理', harnessId: 'codex', permissionMode: 'standard' });
  const taskJ06 = await pc.createTask({ workspaceId: ws.id, title: 'J06 缺失引擎', description: 'missing-bin' });
  busySessionId = sharedJ06.id;
  forceBusy = true;
  await pc.assignTask(taskJ06.id, {
    expectedRevision: taskJ06.revision,
    requestId: 'j06-assign',
    assigneeKind: 'agent',
    assigneeId: 'codex',
    linkedSessionId: sharedJ06.id,
  });
  queues.add(sharedJ06.id, { content: 'J06后续普通消息', harnessId: 'codex' });
  forceBusy = false;
  resolveMode = 'missing';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    queues.advance(sharedJ06.id, true);
    const pDeadline = Date.now() + 1000;
    while (Date.now() < pDeadline && !queues.get(sharedJ06.id).paused) {
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.ok(queues.get(sharedJ06.id).paused, '缺失引擎预检失败应暂停队列');
    const clearDeadline = Date.now() + 500;
    while (Date.now() < clearDeadline && pc.activeStartedRunByTurnId.size > 0) {
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    assert.equal(pc.activeStartedRunByTurnId.size, 0, '预检失败后不得残留按轮次登记的内存记录');
    assert.equal(pc.earlyTurnOutcomes.size, 0, '预检失败后不得残留早到终态缓存');
  }
  resolveMode = 'ok';
  const j06Run = pc.repository.taskDetail(taskJ06.id).runs[0];
  queues.removeExecutionRun(sharedJ06.id, j06Run.id);
  const j06Deadline = Date.now() + 1500;
  while (Date.now() < j06Deadline && !adapterRuns.some(r => r.content.includes('J06后续普通消息'))) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(adapterRuns.some(r => r.content.includes('J06后续普通消息')), '移除失败队首后后续普通消息应自动推进且不再卡旧错误');
  assert.equal(queues.get(sharedJ06.id).paused, null);
});

test('J04 & J05 & J07：待入账消耗占用当日限额；跨截止先补账再停用、跨午夜归属原日；已结算精简载荷并有界清理', async t => {
  // J04：proactiveDailyCap=1，两守望同时到期，仅首笔写账失败 -> 同批/次批/重启最多执行 1 次探针。
  {
    const home = makeTempDir();
    let store = new Store(home);
    let probeCalls = 0;
    let svc;
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    const makeSvc = (s) => new PersonalAssistantService({
      store: s,
      probeRunner: async () => {
        probeCalls += 1;
        return { status: 'anomaly', matched: true, anomaly: true, summary: '异常命中' };
      },
    });
    svc = makeSvc(store);
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 1 });
    const dueIso = new Date(Date.now() - 1000).toISOString();
    const w1 = svc.createWatch({
      kind: 'watch', title: 'J04-1', prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 },
      watchCondition: { probeType: 'file_exists', path: '1' }, idempotencyKey: 'j04-1',
    }).watch;
    const w2 = svc.createWatch({
      kind: 'watch', title: 'J04-2', prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 },
      watchCondition: { probeType: 'file_exists', path: '2' }, idempotencyKey: 'j04-2',
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id IN (?, ?)', dueIso, w1.id, w2.id);
    store.db.exec(`
      CREATE TRIGGER block_j04_usage BEFORE INSERT ON assistant_usage_turns
      BEGIN SELECT RAISE(ABORT, 'usage write fail'); END;
    `);
    await assert.rejects(() => svc.tickWatches(), /usage write fail/);
    assert.equal(probeCalls, 1, '首笔写账失败后同批不得放行第二项突破上限 1');
    await assert.rejects(() => svc.tickWatches(), /usage write fail/);
    assert.equal(probeCalls, 1, '次批仍不得突破上限 1');
    // 重启后仍严格受限
    await svc.close();
    store.close();
    store = new Store(home);
    svc = makeSvc(store);
    await assert.rejects(() => svc.tickWatches(), /usage write fail/);
    assert.equal(probeCalls, 1, '重启后未入账消耗仍必须占用当日限额');
    // 恢复写账后补齐第 1 项，最终当日用量 1、通知 1。
    store.db.exec('DROP TRIGGER block_j04_usage;');
    await svc.tickWatches();
    assert.equal(probeCalls, 1);
    assert.equal(store.get('SELECT count(*) AS n FROM assistant_usage_turns').n, 1);
    assert.equal(store.get("SELECT count(*) AS n FROM execution_outbox WHERE delivery_kind='notification'").n, 1);
  }

  // J05-1：跨截止时间恢复写账 -> 补齐原消耗、停用守望、零过期通知。
  {
    const home = makeTempDir();
    const store = new Store(home);
    let nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    let probeCalls = 0;
    let svc;
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    svc = new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      probeRunner: async () => {
        probeCalls += 1;
        return { status: 'anomaly', matched: true, anomaly: true, summary: '异常命中' };
      },
    });
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 5, timezone: 'UTC' });
    const w = svc.createWatch({
      kind: 'watch', title: 'J05 跨截止补账', prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 1 },
      stopPolicy: 'until_at',
      watchCondition: { probeType: 'file_exists', path: 'x', untilAt: '2026-12-29T10:01:00.000Z' },
      idempotencyKey: 'j05-until',
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', '2026-12-29T10:00:00.000Z', w.id);
    store.db.exec(`
      CREATE TRIGGER block_j05_until_usage BEFORE INSERT ON assistant_usage_turns
      BEGIN SELECT RAISE(ABORT, 'usage fail until'); END;
    `);
    await assert.rejects(() => svc.tickWatches(), /usage fail until/);
    store.db.exec('DROP TRIGGER block_j05_until_usage;');
    nowMs = Date.parse('2026-12-29T10:02:00.000Z'); // 已跨过截止时间
    await svc.tickWatches();
    assert.equal(probeCalls, 1);
    assert.equal(store.get('SELECT count(*) AS n FROM assistant_usage_turns').n, 1, '跨截止恢复必须补齐已发生的消耗');
    assert.equal(svc.repository.getWatch(w.id).enabled, false, '跨截止后守望必须停用');
    assert.equal(store.get("SELECT count(*) AS n FROM execution_outbox WHERE delivery_kind='notification'").n, 0, '跨截止不得发出过期通知');
  }

  // J05-2：UTC 23:59:30 检查但写账失败，次日 00:01:30 恢复 -> 用量归前一日，次日限额 1 仍可用。
  {
    const home = makeTempDir();
    const store = new Store(home);
    let nowMs = Date.parse('2026-12-29T23:59:30.000Z');
    let probeCalls = 0;
    let svc;
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    svc = new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      probeRunner: async () => {
        probeCalls += 1;
        return { status: 'normal', matched: false, anomaly: false, summary: 'ok' };
      },
    });
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 1, timezone: 'UTC' });
    const w = svc.createWatch({
      kind: 'watch', title: 'J05 跨午夜补账', prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 1 },
      watchCondition: { probeType: 'file_exists', path: 'm' },
      idempotencyKey: 'j05-midnight',
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', '2026-12-29T23:59:30.000Z', w.id);
    store.db.exec(`
      CREATE TRIGGER block_j05_mid_usage BEFORE INSERT ON assistant_usage_turns
      BEGIN SELECT RAISE(ABORT, 'usage fail midnight'); END;
    `);
    await assert.rejects(() => svc.tickWatches(), /usage fail midnight/);
    assert.equal(probeCalls, 1);

    store.db.exec('DROP TRIGGER block_j05_mid_usage;');
    nowMs = Date.parse('2026-12-30T00:01:30.000Z');
    await svc.tickWatches();
    assert.equal(probeCalls, 1, '跨午夜恢复不得重跑探针');
    const prevDayRows = store.all('SELECT usage_day FROM assistant_usage_turns');
    assert.equal(prevDayRows.length, 1);
    assert.equal(prevDayRows[0].usage_day, '2026-12-29', '补账必须归属原检查日 2026-12-29');
    assert.equal(svc.repository.getDailyUsageSummary(new Date(nowMs)).proactiveRuns, 0, '次日额度不得被前一日补账占用');
    // 次日首次新检查应正常放行执行
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', '2026-12-30T00:01:30.000Z', w.id);
    await svc.tickWatches();
    assert.equal(probeCalls, 2);
    assert.equal(svc.repository.getDailyUsageSummary(new Date(nowMs)).proactiveRuns, 1);
  }

  // J07：连续结算记录清空大载荷且有界清理超限历史，严格保护待恢复记录。
  {
    const home = makeTempDir();
    const store = new Store(home);
    let nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    let svc;
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    svc = new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      probeRunner: async () => ({ status: 'normal', matched: false, anomaly: false, summary: '大量载荷'.repeat(20) }),
    });
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 20 });
    const w = svc.createWatch({
      kind: 'watch', title: 'J07 清理测试', prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 1 },
      watchCondition: { probeType: 'file_exists', path: 'c' },
      idempotencyKey: 'j07-clean',
    }).watch;
    for (let i = 0; i < 8; i += 1) {
      const due = new Date(nowMs).toISOString();
      store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', due, w.id);
      await svc.tickWatches();
      nowMs += 60_000;
    }
    const settledRows = store.all("SELECT phase, outcome_json, usage_json FROM assistant_watch_occurrences WHERE watch_id=?", w.id);
    assert.equal(settledRows.length, 8);
    assert.ok(settledRows.every(r => r.phase === 'settled' && r.outcome_json === null && r.usage_json === null),
      '已结算守望记录必须清空 outcome_json 与 usage_json 大载荷');
    // 插入一条待恢复记录验证清理绝不误删
    store.run(
      `INSERT INTO assistant_watch_occurrences(occurrence_key, watch_id, watch_revision, scheduled_for, phase, probe_attempts, created_at, updated_at)
       VALUES ('occ-protected-eval', ?, 1, '2026-12-01T00:00:00.000Z', 'evaluated', 1, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
      w.id,
    );
    const pruned = svc.repository.pruneSettledWatchOccurrences(new Date(nowMs), { retainDays: 14, maxSettledPerWatch: 3 });
    assert.equal(pruned, 5, '超出 maxSettledPerWatch=3 的 5 条最旧 settled 记录应被清理');
    assert.ok(svc.repository.getWatchOccurrence('occ-protected-eval'), '待恢复记录严禁被清理');
  }
});

test('K01 & K03：双格式旧卡直接确认复用唯一任务；同轮跨项目旧卡双向确认不误合并且未授权 A 确认后重放不误冲突', async t => {
  const { AssistantToolController } = await import('../src/runtime/assistant-tools.ts');
  const { computeProjectTaskAutoDigest, computeAssistantDraftFingerprintE6deadd } = await import('../src/storage/personal-assistant-repository.ts');

  const home = makeTempDir();
  const wsARoot = makeTempDir();
  const wsBRoot = makeTempDir();
  let ac = new AbortController();
  let store = new Store(home);
  let svc = new PersonalAssistantService({ store, signal: ac.signal });
  const wsA = store.createWorkspace({ name: 'KAlpha', kind: 'coding', rootPath: wsARoot });
  const wsB = store.createWorkspace({ name: 'KBeta', kind: 'coding', rootPath: wsBRoot });
  t.after(async () => {
    ac.abort();
    await svc?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(wsARoot);
    removeTempDir(wsBRoot);
  });

  const topic = svc.ensureHomeTopic();
  const reopen = async () => {
    await svc.close();
    store.close();
    ac = new AbortController();
    store = new Store(home);
    svc = new PersonalAssistantService({ store, signal: ac.signal });
    return new AssistantToolController(() => svc);
  };

  // K01-1：e6deadd 空正文未授权 A 旧待确认卡（ws=NULL） + b35cd2f 标题正文授权 A 直接执行记录（ws=A）。
  // 跳过重放直接确认旧卡选择 A -> 必须复用唯一任务并关闭旧卡，零新增任务/运行/投递。
  {
    const turnId = 'k01-mixed-turn';
    const title = '双格式旧卡任务';
    const emptyDigestA = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: '',
      harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
    });
    const titleDigestA = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: title,
      harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
    });
    assert.notEqual(emptyDigestA, titleDigestA);

    svc.updateProfile({ authorizedWorkspaceIds: [], permissionCap: 'standard' });
    const oldPending = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '请选择要执行的目标已授权项目（系统不会默认选第一个项目）',
      payload: { description: '' }, idempotencyKey: `proj:${turnId}:confirm:${emptyDigestA}`,
    }).draft;
    const oldFp = computeAssistantDraftFingerprintE6deadd({
      topicId: topic.sessionId, draftKind: 'project_task', workspaceId: null,
      title, summary: oldPending.summary, payload: { description: '' }, directExecute: false,
    });
    store.run(
      'UPDATE assistant_action_drafts SET request_fingerprint=?, payload_json=? WHERE id=?',
      oldFp, JSON.stringify({ description: '' }), oldPending.id,
    );

    svc.updateProfile({ authorizedWorkspaceIds: [wsA.id], permissionCap: 'standard' });
    const directRes = svc.createProjectTaskDirect({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: title,
      idempotencyKey: `proj:${turnId}:direct:${titleDigestA}`,
    });
    // 抹去 _origin* 字段模拟 b35cd2f 旧库直接执行记录。
    store.run(
      'UPDATE assistant_action_drafts SET payload_json=? WHERE id=?',
      JSON.stringify({ description: title, autoStart: true, directExecute: true }), directRes.draft.id,
    );

    const beforeTasks = store.get('SELECT COUNT(*) AS n FROM project_tasks').n;
    const beforeRuns = store.get('SELECT COUNT(*) AS n FROM execution_runs').n;
    const beforeOutbox = store.get('SELECT COUNT(*) AS n FROM execution_outbox').n;

    // 跳过重放直接确认旧卡选择 A。
    const confirmed = svc.confirmDraft(oldPending.id, { expectedRevision: oldPending.revision, workspaceId: wsA.id });
    assert.equal(confirmed.duplicate, true);
    assert.equal(confirmed.taskId, directRes.taskId, '直接确认双格式旧卡必须复用唯一任务');
    assert.equal(store.get('SELECT COUNT(*) AS n FROM project_tasks').n, beforeTasks);
    assert.equal(store.get('SELECT COUNT(*) AS n FROM execution_runs').n, beforeRuns);
    assert.equal(store.get('SELECT COUNT(*) AS n FROM execution_outbox').n, beforeOutbox);
    assert.equal(svc.repository.getDraft(oldPending.id)?.status, 'cancelled');

    // 双击旧卡幂等返回唯一任务。
    const doubleClick = svc.confirmDraft(oldPending.id, { workspaceId: wsA.id });
    assert.equal(doubleClick.duplicate, true);
    assert.equal(doubleClick.taskId, directRes.taskId);

    // 重启后重放仍返回唯一任务。
    const tools = await reopen();
    const replayed = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId },
      { workspaceId: wsA.id, title },
    );
    assert.equal(replayed.status, 'started');
    assert.equal(replayed.duplicate, true);
    assert.equal(replayed.taskId, directRes.taskId);
  }

  // K01-2：存在两条相互矛盾的等价已确认任务时，直接确认第三张旧卡必须报 40901 转人工核对。
  {
    const turnId = 'k01-conflict-turn';
    const title = '矛盾历史任务';
    const emptyDigestA = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: '',
      harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
    });
    const titleDigestA = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: title,
      harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
    });
    const d1 = svc.createProjectTaskDirect({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: title,
      idempotencyKey: `proj:${turnId}:direct:${titleDigestA}`,
    });
    store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?',
      JSON.stringify({ description: title, autoStart: true, directExecute: true }), d1.draft.id);
    const d2 = svc.createProjectTaskDirect({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: title,
      idempotencyKey: `proj:${turnId}:req:${titleDigestA}`,
    });
    store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?',
      JSON.stringify({ description: title, autoStart: true, directExecute: true }), d2.draft.id);
    const pending = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '请选择要执行的目标已授权项目（系统不会默认选第一个项目）',
      payload: { description: '' }, idempotencyKey: `proj:${turnId}:confirm:${emptyDigestA}`,
    }).draft;
    assert.throws(
      () => svc.confirmDraft(pending.id, { expectedRevision: pending.revision, workspaceId: wsA.id }),
      err => err?.code === 40901,
      '存在多份矛盾已确认任务时必须阻断并要求人工核对',
    );
  }

  // K03-1：同轮两张 e6deadd 仅标题旧卡（卡1 指定未授权 A、卡2 未指定项目），正序与反序确认均独立落入 A 与 B。
  for (const order of ['unspecified_first', 'specified_first']) {
    const turnId = `k03-order-${order}`;
    const title = `跨项目旧卡-${order}`;
    const digestA = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: '',
      harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
    });
    const digestNull = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: null, title, description: '',
      harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
    });
    svc.updateProfile({ authorizedWorkspaceIds: [], permissionCap: 'standard' });
    const cardA = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '目标项目未获授权，请先核对授权范围',
      payload: { description: '' }, idempotencyKey: `proj:${turnId}:confirm:${digestA}`,
    }).draft;
    const cardNull = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '请选择要执行的目标已授权项目（系统不会默认选第一个项目）',
      payload: { description: '' }, idempotencyKey: `proj:${turnId}:confirm:${digestNull}`,
    }).draft;
    for (const c of [cardA, cardNull]) {
      const fp = computeAssistantDraftFingerprintE6deadd({
        topicId: topic.sessionId, draftKind: 'project_task', workspaceId: null,
        title, summary: c.summary, payload: { description: '' }, directExecute: false,
      });
      store.run('UPDATE assistant_action_drafts SET request_fingerprint=?, payload_json=? WHERE id=?',
        fp, JSON.stringify({ description: '' }), c.id);
    }

    svc.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id], permissionCap: 'standard' });
    const res = order === 'unspecified_first'
      ? {
          b: svc.confirmDraft(cardNull.id, { expectedRevision: cardNull.revision, workspaceId: wsB.id }),
          a: svc.confirmDraft(cardA.id, { expectedRevision: cardA.revision, workspaceId: wsA.id }),
        }
      : {
          a: svc.confirmDraft(cardA.id, { expectedRevision: cardA.revision, workspaceId: wsA.id }),
          b: svc.confirmDraft(cardNull.id, { expectedRevision: cardNull.revision, workspaceId: wsB.id }),
        };
    assert.notEqual(res.a.taskId, res.b.taskId, `${order} 下两张不同原始来源旧卡严禁误合并`);
    assert.equal(store.get('SELECT workspace_id FROM project_tasks WHERE id=?', res.a.taskId).workspace_id, wsA.id);
    assert.equal(store.get('SELECT workspace_id FROM project_tasks WHERE id=?', res.b.taskId).workspace_id, wsB.id);

    const tools = await reopen();
    const replayA = tools.requestProjectTask({ sessionId: topic.sessionId, turnId }, { workspaceId: wsA.id, title });
    const replayNull = tools.requestProjectTask({ sessionId: topic.sessionId, turnId }, { title });
    assert.equal(replayA.taskId, res.a.taskId);
    assert.equal(replayNull.taskId, res.b.taskId);
  }

  // K03-2：单张 b35cd2f 未授权 A 旧卡，授权后确认到 A（以及另一张改选 B），重启后原指定 A 重放精准命中不报 40901。
  for (const confirmTarget of [wsA.id, wsB.id]) {
    const turnId = `k03-single-${confirmTarget}`;
    const title = `未授权A确认后重放-${confirmTarget}`;
    const digestA = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: title,
      harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
    });
    svc.updateProfile({ authorizedWorkspaceIds: [], permissionCap: 'standard' });
    const card = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '目标项目未获授权，请先核对授权范围',
      payload: { description: title }, idempotencyKey: `proj:${turnId}:confirm:${digestA}`,
    }).draft;
    store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?',
      JSON.stringify({ description: title }), card.id);
    svc.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id], permissionCap: 'standard' });
    const confirmed = svc.confirmDraft(card.id, { expectedRevision: card.revision, workspaceId: confirmTarget });
    const tools = await reopen();
    const replayed = tools.requestProjectTask({ sessionId: topic.sessionId, turnId }, { workspaceId: wsA.id, title });
    assert.equal(replayed.status, 'started');
    assert.equal(replayed.duplicate, true);
    assert.equal(replayed.taskId, confirmed.taskId);
  }
});

test('K02：队列处于手动暂停、上一轮已停止或等待确认时移除/取消队首严禁自动发送后续消息', async t => {
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');
  const { HarnessRegistry } = await import('../src/runtime/harnesses/registry.ts');
  const { NativeAdapter } = await import('../src/runtime/harnesses/native-adapter.ts');
  const { GitCheckpoints } = await import('../src/storage/git-checkpoints.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const { PermissionGate } = await import('../src/runtime/permission-gate.ts');
  const { DatabaseWriter } = await import('../src/storage/database-writer.ts');
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');

  const home = makeTempDir();
  const repoDir = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  const writer = new DatabaseWriter(home);
  const ws = store.createWorkspace({ name: 'K02Repo', kind: 'coding', rootPath: repoDir });
  const adapterRuns = [];
  let releaseResolve = null;
  let resolveGate = null;
  let resolveMode = 'ok';
  let forceBusy = false;
  let busySessionId = '';
  let router;
  let queues;
  let pc;
  let assistant;

  t.after(async () => {
    ac.abort();
    releaseResolve?.();
    pc?.dispose();
    await assistant?.close();
    try { await router?.close(); } finally { await writer.close(); }
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(repoDir);
  });

  const fakeNativeLoop = { isActive: () => false, run: () => {}, close: async () => {} };
  const nativeAdapter = new NativeAdapter(fakeNativeLoop, store, {
    select: () => ({ id: 'm1', provider: { id: 'p1', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', models: ['m1'] } }),
  });
  const fakeExt = {
    id: 'codex', kind: 'cli', label: 'Mock Codex K02',
    capabilities: { canBeMaster: true, supportsSteering: false },
    probe: async () => ({ available: true, version: '1.0.0' }),
    run: async (req, callbacks) => {
      adapterRuns.push({ sessionId: req.sessionId, content: req.input.content });
      callbacks?.delivered?.();
    },
  };
  const registry = new HarnessRegistry([nativeAdapter, fakeExt], () => ({}));
  registry.resolveExecutableAsync = async () => {
    if (resolveGate) await resolveGate;
    return resolveMode === 'missing' ? null : process.execPath;
  };
  const publish = (type, data) => {
    if (pc) pc.observeEvent(type, data, { authoritative: true });
  };
  router = new SessionRouter({
    store, writer, native: nativeAdapter, registry,
    checkpoints: new GitCheckpoints(store, home),
    snapshots: new Snapshots(store, home),
    gate: new PermissionGate(store, () => {}),
    publish,
  });
  queues = new MessageQueues({
    store, agent: router, publish, hasPending: () => false, acceptsInstruction: () => false,
    isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
    checkAvailable: () => {}, startWorkflow: async () => {}, startDag: async () => {},
    editDagPrompt: () => {}, cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: (runId, reason) => pc?.cancelQueuedExecutionRun(runId, reason),
  });
  assistant = new PersonalAssistantService({ store, signal: ac.signal });
  pc = new ProjectControlService({
    home, store, writer, agent: router, queues, registry, assistant, publish,
    isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
    signal: ac.signal,
  });

  // 场景 1：队首异步预检中手动暂停 -> 预检失败 -> 取消/删除队首 -> 保持「已手动暂停」，适配器调用 0。
  {
    const sess = store.createSession({ workspaceId: ws.id, title: 'K02-manual', harnessId: 'codex', permissionMode: 'standard' });
    const task = await pc.createTask({ workspaceId: ws.id, title: 'K02 手动暂停任务', description: 'd' });
    busySessionId = sess.id;
    forceBusy = true;
    await pc.assignTask(task.id, { requestId: 'k02-manual-req', expectedRevision: task.revision, assigneeKind: 'agent', assigneeId: 'codex', linkedSessionId: sess.id });
    queues.add(sess.id, { content: 'K02手动暂停后续消息', harnessId: 'codex' });
    forceBusy = false;

    resolveMode = 'missing';
    resolveGate = new Promise(res => { releaseResolve = res; });
    queues.advance(sess.id, true);
    await new Promise(r => setTimeout(r, 20));
    const qMid = queues.get(sess.id);
    queues.edit(sess.id, { op: 'pause', revision: qMid.revision });
    assert.equal(queues.get(sess.id).paused, '已手动暂停');
    releaseResolve();
    resolveGate = null;
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && router.isActive(sess.id)) await new Promise(r => setTimeout(r, 15));
    assert.equal(queues.get(sess.id).paused, '已手动暂停', '预检失败不得覆盖手动暂停');

    const runId = pc.repository.taskDetail(task.id).runs[0].id;
    queues.removeExecutionRun(sess.id, runId);
    await new Promise(r => setTimeout(r, 50));
    assert.equal(queues.get(sess.id).paused, '已手动暂停', '移除队首后仍应保持手动暂停');
    assert.equal(adapterRuns.filter(r => r.sessionId === sess.id).length, 0);
  }

  // 场景 2：队列因「上一轮已停止」暂停，通过 removeExecutionRun 与 edit(remove) 取消/删除队首均不得推进下一条。
  for (const op of ['cancel', 'remove']) {
    const sess = store.createSession({ workspaceId: ws.id, title: `K02-stop-${op}`, harnessId: 'codex', permissionMode: 'standard' });
    const task = await pc.createTask({ workspaceId: ws.id, title: `K02 上轮停止-${op}`, description: 'd' });
    busySessionId = sess.id;
    forceBusy = true;
    await pc.assignTask(task.id, { requestId: `k02-stop-${op}`, expectedRevision: task.revision, assigneeKind: 'agent', assigneeId: 'codex', linkedSessionId: sess.id });
    queues.add(sess.id, { content: `K02上轮停止后续-${op}`, harnessId: 'codex' });
    forceBusy = false;
    queues.pause(sess.id, '上一轮已停止');
    const qBefore = queues.get(sess.id);
    if (op === 'cancel') {
      queues.removeExecutionRun(sess.id, pc.repository.taskDetail(task.id).runs[0].id);
    } else {
      queues.edit(sess.id, { op: 'remove', revision: qBefore.revision, id: qBefore.items[0].id });
    }
    await new Promise(r => setTimeout(r, 50));
    assert.equal(queues.get(sess.id).paused, '上一轮已停止');
    assert.equal(adapterRuns.filter(r => r.sessionId === sess.id).length, 0);
    assert.equal(store.get("SELECT COUNT(*) AS n FROM events WHERE session_id=? AND type IN ('user_message','turn_started')", sess.id).n, 0);
  }

  // 场景 3：队列因「当前轮已结束，请确认后继续」暂停，取消/删除队首同样不得自动发送下一条。
  {
    const sess = store.createSession({ workspaceId: ws.id, title: 'K02-wait', harnessId: 'codex', permissionMode: 'standard' });
    const task = await pc.createTask({ workspaceId: ws.id, title: 'K02 等待确认', description: 'd' });
    busySessionId = sess.id;
    forceBusy = true;
    await pc.assignTask(task.id, { requestId: 'k02-wait-req', expectedRevision: task.revision, assigneeKind: 'agent', assigneeId: 'codex', linkedSessionId: sess.id });
    queues.add(sess.id, { content: 'K02等待确认后续消息', harnessId: 'codex' });
    forceBusy = false;
    // 模拟当前轮刚结束但尚有队列项等待确认。
    const qInit = queues.get(sess.id);
    assert.equal(qInit.items.length, 2);
    queues.pause(sess.id, '当前轮已结束，请确认后继续');
    assert.equal(queues.get(sess.id).paused, '当前轮已结束，请确认后继续');
    const qBefore = queues.get(sess.id);
    queues.edit(sess.id, { op: 'remove', revision: qBefore.revision, id: qBefore.items[0].id });
    await new Promise(r => setTimeout(r, 50));
    assert.equal(queues.get(sess.id).paused, '当前轮已结束，请确认后继续');
    assert.equal(queues.get(sess.id).items.length, 1);
    assert.equal(adapterRuns.filter(r => r.sessionId === sess.id).length, 0);
  }
});

test('K04 & K05 & K08：full_turn 消耗不双计不漏检；删待补账守望不退额度；旧版检查补账后放弃并可清理', async t => {
  // K04：proactiveDailyCap=2，两项 full_turn 同时到期，第一项运行时先记账但推进游标失败 -> 第一项只占 1 个名额，第二项正常执行。
  {
    const home = makeTempDir();
    let store = new Store(home);
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    let svc;
    let modelCalls = 0;
    let failCursorOnce = true;
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    const buildSvc = () => new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      fullTurnRunner: async (watch, ctx) => {
        modelCalls += 1;
        const turnId = `k04-turn-${modelCalls}`;
        const sessionId = svc.ensureHomeTopic().sessionId;
        ctx.onRuntimeTurnStarted?.({ sessionId, turnId });
        // 模拟真实运行时 task_usage 先到账。
        svc.observeTaskUsage({
          sessionId, turnId, calls: 1, inputTokens: 100, outputTokens: 20, elapsedMs: 50, costUsd: 0.01, revision: 1,
        });
        return {
          status: 'normal', matched: false, anomaly: false, summary: `ok-${watch.title}`,
          evidence: { sessionId, turnId },
          usageTrackedByRuntime: true,
        };
      },
    });
    svc = buildSvc();
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 2 });
    const origAdvance = svc.repository.advanceWatchAfterCheck.bind(svc.repository);
    svc.repository.advanceWatchAfterCheck = (id, input) => {
      if (failCursorOnce) {
        failCursorOnce = false;
        throw new Error('模拟推进游标写入失败');
      }
      return origAdvance(id, input);
    };
    const w1 = svc.createWatch({
      kind: 'periodic', title: 'K04-1', prompt: 'check1', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn',
      notifyPolicy: 'on_anomaly', idempotencyKey: 'k04-1',
    }).watch;
    const w2 = svc.createWatch({
      kind: 'periodic', title: 'K04-2', prompt: 'check2', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn',
      notifyPolicy: 'on_anomaly', idempotencyKey: 'k04-2',
    }).watch;
    const due1 = new Date(nowMs - 1000).toISOString();
    const due2 = new Date(nowMs).toISOString();
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', due1, w1.id);
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', due2, w2.id);

    await assert.rejects(() => svc.tickWatches(), /模拟推进游标写入失败/);
    assert.equal(modelCalls, 2, '第一项已记账后不得双计导致第二项被 budget_blocked');
    const sum1 = svc.repository.getDailyUsageSummary(new Date(nowMs));
    assert.equal(sum1.proactiveRuns, 2);
    assert.equal(sum1.calls, 2);

    // 解除故障并重启，总消耗保持 2，不重复调用模型。
    await svc.close();
    store.close();
    store = new Store(home);
    svc = buildSvc();
    await svc.tickWatches();
    assert.equal(modelCalls, 2);
    const sum2 = svc.repository.getDailyUsageSummary(new Date(nowMs));
    assert.equal(sum2.proactiveRuns, 2);
    assert.equal(sum2.calls, 2);
  }

  // K05：每日上限 1，首项探针写账失败 -> 删除守望（故障未解除 & 故障解除后）均不得退回额度，第二项不得执行。
  for (const failOnDelete of [false, true]) {
    const home = makeTempDir();
    let store = new Store(home);
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    let svc;
    let probeCalls = 0;
    let blockUsageWrite = true;
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    const buildSvc = () => {
      const s = new PersonalAssistantService({
        store,
        now: () => new Date(nowMs),
        probeRunner: async () => {
          probeCalls += 1;
          return { status: 'anomaly', matched: true, anomaly: true, summary: 'hit', usage: { calls: 1, inputTokens: 10, outputTokens: 5, costUsd: 0 } };
        },
      });
      const origRecord = s.repository.recordUsageTurn.bind(s.repository);
      s.repository.recordUsageTurn = (input, d) => {
        if (blockUsageWrite) throw new Error('模拟用量表写故障');
        return origRecord(input, d);
      };
      return s;
    };
    svc = buildSvc();
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 1 });
    const w1 = svc.createWatch({
      kind: 'watch', title: `K05-1-${failOnDelete}`, prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 },
      watchCondition: { probeType: 'file_exists', path: 'a' },
      idempotencyKey: `k05-1-${failOnDelete}`,
    }).watch;
    const w2 = svc.createWatch({
      kind: 'watch', title: `K05-2-${failOnDelete}`, prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 },
      watchCondition: { probeType: 'file_exists', path: 'b' },
      idempotencyKey: `k05-2-${failOnDelete}`,
    }).watch;
    const due1 = new Date(nowMs - 1000).toISOString();
    const due2 = new Date(nowMs).toISOString();
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', due1, w1.id);
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', due2, w2.id);

    await assert.rejects(() => svc.tickWatches(), /模拟用量表写故障/);
    assert.equal(probeCalls, 1);
    assert.equal(svc.repository.getDailyUsageSummary(new Date(nowMs)).proactiveRuns, 1);

    if (!failOnDelete) blockUsageWrite = false;
    svc.deleteWatch(w1.id);
    assert.equal(svc.repository.getDailyUsageSummary(new Date(nowMs)).proactiveRuns, 1, '删除守望不得退回已消耗额度');

    blockUsageWrite = false;
    await svc.close();
    store.close();
    store = new Store(home);
    svc = buildSvc();
    await svc.tickWatches();
    assert.equal(probeCalls, 1, '第二项不得执行');
    assert.equal(svc.repository.getDailyUsageSummary(new Date(nowMs)).proactiveRuns, 1);
    assert.equal(store.get("SELECT COUNT(*) AS n FROM execution_outbox WHERE delivery_kind='notification'").n, 0, '已删守望不得再发通知');
  }

  // K08：探针运行中改名 + 写账失败后改名重启 -> 旧结果不覆盖、不通知、补账仅一次且转为 abandoned 清空载荷，推进 30 天可清理。
  {
    const home = makeTempDir();
    let store = new Store(home);
    let nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    let svc;
    let releaseProbe = null;
    let probeGate = null;
    let blockUsageWrite = false;
    t.after(async () => {
      releaseProbe?.();
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    const buildSvc = () => {
      const s = new PersonalAssistantService({
        store,
        now: () => new Date(nowMs),
        probeRunner: async () => {
          if (probeGate) await probeGate;
          return { status: 'anomaly', matched: true, anomaly: true, summary: 'stale-hit', usage: { calls: 1, inputTokens: 15, outputTokens: 5, costUsd: 0 } };
        },
      });
      const origRecord = s.repository.recordUsageTurn.bind(s.repository);
      s.repository.recordUsageTurn = (input, d) => {
        if (blockUsageWrite) throw new Error('模拟记账失败');
        return origRecord(input, d);
      };
      return s;
    };
    svc = buildSvc();
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 10 });
    const w = svc.createWatch({
      kind: 'watch', title: 'K08 原标题', prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 },
      watchCondition: { probeType: 'file_exists', path: 'x' },
      idempotencyKey: 'k08-edit',
    }).watch;
    const due1 = new Date(nowMs).toISOString();
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', due1, w.id);

    probeGate = new Promise(res => { releaseProbe = res; });
    const tickPromise = svc.tickWatches();
    await new Promise(r => setTimeout(r, 20));
    // 运行中仅修改标题。
    svc.updateWatch(w.id, { title: 'K08 新标题' });
    releaseProbe();
    probeGate = null;
    await tickPromise;

    assert.equal(svc.repository.getWatch(w.id)?.title, 'K08 新标题');
    assert.equal(store.get("SELECT COUNT(*) AS n FROM execution_outbox WHERE delivery_kind='notification'").n, 0);
    const occ1 = store.all('SELECT phase, outcome_json, usage_json FROM assistant_watch_occurrences WHERE watch_id=?', w.id);
    assert.equal(occ1.length, 1);
    assert.equal(occ1[0].phase, 'abandoned');
    assert.equal(occ1[0].outcome_json, null);
    assert.equal(occ1[0].usage_json, null);

    // 写账失败后改名并重启，补账仅记 1 次并转为 abandoned 清空载荷。
    nowMs += 60_000;
    blockUsageWrite = true;
    const due2 = new Date(nowMs).toISOString();
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', due2, w.id);
    await assert.rejects(() => svc.tickWatches(), /模拟记账失败/);
    svc.updateWatch(w.id, { title: 'K08 再次改名' });
    blockUsageWrite = false;
    await svc.close();
    store.close();
    store = new Store(home);
    svc = buildSvc();
    await svc.tickWatches();
    const occs = store.all('SELECT phase, outcome_json, usage_json FROM assistant_watch_occurrences WHERE watch_id=?', w.id);
    assert.ok(occs.every(o => o.phase === 'abandoned' && o.outcome_json === null && o.usage_json === null));
    assert.equal(store.get("SELECT COUNT(*) AS n FROM execution_outbox WHERE delivery_kind='notification'").n, 0);

    // 推进 30 天执行清理，0 残留。
    nowMs += 30 * 24 * 60 * 60_000;
    svc.repository.pruneSettledWatchOccurrences(new Date(nowMs));
    assert.equal(store.get('SELECT COUNT(*) AS n FROM assistant_watch_occurrences WHERE watch_id=?', w.id).n, 0);
  }
});

test('K06 & K07：预检等待中切换复验提交或删除目录必须阻断且不消费队首；running 复验崩溃重启必须清理临时工作树', async t => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync, rmSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');
  const { HarnessRegistry } = await import('../src/runtime/harnesses/registry.ts');
  const { NativeAdapter } = await import('../src/runtime/harnesses/native-adapter.ts');
  const { GitCheckpoints } = await import('../src/storage/git-checkpoints.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const { PermissionGate } = await import('../src/runtime/permission-gate.ts');
  const { DatabaseWriter } = await import('../src/storage/database-writer.ts');

  const home = makeTempDir();
  const repoDir = makeTempDir();
  let ac = new AbortController();
  let store = new Store(home);
  let writer = new DatabaseWriter(home);
  let pc;
  let router;
  let queues;
  let assistant;
  let releaseResolve = null;
  let resolveGate = null;
  let onResolveStarted = null;
  let forceBusy = false;
  let busySessionId = '';
  const adapterRuns = [];

  t.after(async () => {
    releaseResolve?.();
    ac.abort();
    pc?.dispose();
    await assistant?.close();
    try { await router?.close(); } finally { await writer.close(); }
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(repoDir);
  });

  writeFileSync(join(repoDir, 'k.txt'), 'c1\n');
  execFileSync('git', ['-C', repoDir, 'init', '-q']);
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, '-c', 'user.name=T', '-c', 'user.email=t@t.local', 'commit', '-qm', 'c1']);
  const commit1 = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  writeFileSync(join(repoDir, 'k.txt'), 'c2\n');
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, '-c', 'user.name=T', '-c', 'user.email=t@t.local', 'commit', '-qm', 'c2']);
  const commit2 = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

  const ws = store.createWorkspace({ name: 'K06Repo', kind: 'coding', rootPath: repoDir });
  const buildStack = () => {
    const fakeNativeLoop = { isActive: () => false, run: () => {}, close: async () => {} };
    const nativeAdapter = new NativeAdapter(fakeNativeLoop, store, {
      select: () => ({ id: 'm1', provider: { id: 'p1', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', models: ['m1'] } }),
    });
    const fakeExt = {
      id: 'codex', kind: 'cli', label: 'Mock Codex K06',
      capabilities: { canBeMaster: true, supportsSteering: false },
      probe: async () => ({ available: true, version: '1.0.0' }),
      run: async (req, callbacks) => {
        const headSha = execFileSync('git', ['-C', req.cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
        adapterRuns.push({ sessionId: req.sessionId, cwd: req.cwd, headSha });
        callbacks?.delivered?.();
      },
    };
    const registry = new HarnessRegistry([nativeAdapter, fakeExt], () => ({}));
    registry.resolveExecutableAsync = async () => {
      onResolveStarted?.();
      if (resolveGate) await resolveGate;
      return process.execPath;
    };
    const publish = (type, data) => {
      if (pc) pc.observeEvent(type, data, { authoritative: true });
    };
    router = new SessionRouter({
      store, writer, native: nativeAdapter, registry,
      checkpoints: new GitCheckpoints(store, home),
      snapshots: new Snapshots(store, home),
      gate: new PermissionGate(store, () => {}),
      publish,
    });
    queues = new MessageQueues({
      store, agent: router, publish, hasPending: () => false, acceptsInstruction: () => false,
      isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
      checkAvailable: () => {}, startWorkflow: async () => {}, startDag: async () => {},
      editDagPrompt: () => {}, cancelQueuedDag: () => {},
      cancelQueuedExecutionRun: (runId, reason) => pc?.cancelQueuedExecutionRun(runId, reason),
    });
    assistant = new PersonalAssistantService({ store, signal: ac.signal });
    pc = new ProjectControlService({
      home, store, writer, agent: router, queues, registry, assistant, publish,
      isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
      signal: ac.signal,
    });
  };
  buildStack();

  // K06：队列出队路径在 resolveExecutableAsync 等待期间切换临时复验工作树至 commit2 或删除目录 -> 必须阻断启动、保留队首、零适配器调用。
  for (const tamperMode of ['switch_sha', 'remove_dir']) {
    const sess = store.createSession({ workspaceId: ws.id, title: `K06-${tamperMode}`, harnessId: 'codex', permissionMode: 'standard' });
    const task = await pc.createTask({ workspaceId: ws.id, title: `K06-${tamperMode}`, description: 'verify' });
    store.run("UPDATE project_tasks SET status='failed' WHERE id=?", task.id);
    const cur = pc.repository.task(task.id);
    busySessionId = sess.id;
    forceBusy = true;
    await pc.verifyTask(task.id, {
      requestId: `k06-${tamperMode}`,
      expectedRevision: cur.revision,
      targetSha: commit1,
      assigneeKind: 'agent',
      assigneeId: 'codex',
      linkedSessionId: sess.id,
      harnessId: 'codex',
    });
    forceBusy = false;
    assert.equal(queues.get(sess.id).items.length, 1, `${tamperMode} 复验任务应已入队`);
    const run = pc.repository.taskDetail(task.id).runs[0];
    assert.ok(run.worktreePath && existsSync(run.worktreePath));

    resolveGate = new Promise(res => { releaseResolve = res; });
    const resolveStarted = new Promise(res => { onResolveStarted = res; });
    queues.advance(sess.id, true);
    await resolveStarted;
    onResolveStarted = null;
    if (tamperMode === 'switch_sha') {
      execFileSync('git', ['-C', run.worktreePath, 'checkout', '-q', '--detach', commit2]);
    } else {
      rmSync(run.worktreePath, { recursive: true, force: true });
    }
    releaseResolve();
    resolveGate = null;
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline && !queues.get(sess.id).paused) await new Promise(r => setTimeout(r, 15));
    const qAfter = queues.get(sess.id);
    assert.ok(qAfter.paused, `${tamperMode} 必须暂停队列`);
    assert.equal(qAfter.items.length, 1, `${tamperMode} 必须保留队首未消费`);
    assert.equal(adapterRuns.filter(r => r.sessionId === sess.id).length, 0);
    assert.equal(store.get("SELECT COUNT(*) AS n FROM events WHERE session_id=? AND type='user_message'", sess.id).n, 0);
  }

  // K07：已出队处于 running 状态的复验崩溃重启 -> 状态变为 interrupted，临时工作树目录/Git登记/DB路径全清理且重复重启幂等；queued 复验保留。
  {
    const sessRun = store.createSession({ workspaceId: ws.id, title: 'K07-running', harnessId: 'codex', permissionMode: 'standard' });
    const tRun = await pc.createTask({ workspaceId: ws.id, title: 'K07 运行中中断', description: 'verify' });
    store.run("UPDATE project_tasks SET status='failed' WHERE id=?", tRun.id);
    busySessionId = sessRun.id;
    forceBusy = true;
    await pc.verifyTask(tRun.id, {
      requestId: 'k07-running',
      expectedRevision: pc.repository.task(tRun.id).revision,
      targetSha: commit1,
      assigneeKind: 'agent',
      assigneeId: 'codex',
      linkedSessionId: sessRun.id,
      harnessId: 'codex',
    });
    forceBusy = false;
    const run = pc.repository.taskDetail(tRun.id).runs[0];
    const wtPath = run.worktreePath;
    assert.ok(wtPath && existsSync(wtPath));
    // 模拟已出队进入 running 状态且尚未写入终态即崩盘（直接落库，不触发内存完成回调）。
    store.run("UPDATE execution_runs SET status='running', turn_id='k07-turn-1', worktree_ephemeral=1 WHERE id=?", run.id);
    store.run("UPDATE session_queues SET items_json='[]', item_count=0, paused=NULL WHERE session_id=?", sessRun.id);

    // 同时构造一个仍处于 queued 的复验任务，验证重启不得误删其工作树。
    const sessQueued = store.createSession({ workspaceId: ws.id, title: 'K07-queued', harnessId: 'codex', permissionMode: 'standard' });
    const tQueued = await pc.createTask({ workspaceId: ws.id, title: 'K07 排队中保留', description: 'verify' });
    store.run("UPDATE project_tasks SET status='failed' WHERE id=?", tQueued.id);
    queues.add(sessQueued.id, { content: 'blocker', harnessId: 'codex' });
    queues.pause(sessQueued.id, '已手动暂停');
    await pc.verifyTask(tQueued.id, {
      requestId: 'k07-queued',
      expectedRevision: pc.repository.task(tQueued.id).revision,
      targetSha: commit1,
      assigneeKind: 'agent',
      assigneeId: 'codex',
      linkedSessionId: sessQueued.id,
      harnessId: 'codex',
    });
    const queuedRun = pc.repository.taskDetail(tQueued.id).runs[0];
    assert.ok(queuedRun.worktreePath && existsSync(queuedRun.worktreePath));

    // 重启恢复。
    pc.dispose();
    await assistant.close();
    await router.close();
    await writer.close();
    store.close();
    ac = new AbortController();
    store = new Store(home);
    writer = new DatabaseWriter(home);
    buildStack();
    await pc.start();

    const afterRun = pc.repository.run(run.id);
    assert.equal(afterRun.status, 'interrupted');
    assert.equal(afterRun.worktreePath, null, '已中断复验必须清空 worktree_path');
    assert.equal(existsSync(wtPath), false, '已中断复验必须删除临时工作树目录');
    assert.equal(hasRegisteredWorktree(repoDir, wtPath), false, 'git worktree list 不得残留已中断复验条目');
    assert.ok(existsSync(queuedRun.worktreePath), '仍处于 queued 的复验工作树必须保留');

    // 二次重启幂等。
    const second = pc.repository.reconcileAfterRestart();
    assert.equal(second.cleanupWorktrees.length, 0);
  }
});

test('P1-1：完整轮次结束早于用量事件时保留预占，重启不退回、不超额启动且迟到事件原子抵扣不双计', async t => {
  const home = makeTempDir();
  let store = new Store(home);
  let nowMs = Date.parse('2026-12-29T10:00:00.000Z');
  let svc;
  let modelStarts = 0;
  let capturedSessionId = '';
  let capturedTurnId = '';
  t.after(async () => {
    await svc?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
  });

  const buildSvc = () => new PersonalAssistantService({
    store,
    now: () => new Date(nowMs),
    fullTurnRunner: async (watch, ctx) => {
      modelStarts += 1;
      const sessionId = svc.ensureHomeTopic().sessionId;
      const turnId = `p1-1-turn-${modelStarts}`;
      capturedSessionId = sessionId;
      capturedTurnId = turnId;
      ctx.onRuntimeTurnStarted?.({ sessionId, turnId });
      // 模拟真实适配器：业务结果先完成，但 task_usage 尚未到达。
      return {
        status: 'normal',
        matched: false,
        anomaly: false,
        summary: `done-${watch.title}`,
        evidence: { sessionId, turnId },
        usageTrackedByRuntime: true,
      };
    },
  });

  svc = buildSvc();
  const topic = svc.ensureHomeTopic();
  svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 1 });
  const w1 = svc.createWatch({
    kind: 'periodic', title: 'P1-1-first', prompt: 'c1', originTopicId: topic.sessionId,
    rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn',
    notifyPolicy: 'on_anomaly', idempotencyKey: 'p1-1-w1',
  }).watch;
  const w2 = svc.createWatch({
    kind: 'periodic', title: 'P1-1-second', prompt: 'c2', originTopicId: topic.sessionId,
    rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn',
    notifyPolicy: 'on_anomaly', idempotencyKey: 'p1-1-w2',
  }).watch;
  store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs - 1000).toISOString(), w1.id);
  store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs).toISOString(), w2.id);

  await svc.tickWatches();
  assert.equal(modelStarts, 1, '上限为 1 且首轮用量未到账时，第二项不得越限启动');
  const occRow = store.get(
    'SELECT phase, usage_state, outcome_json, usage_json, runtime_session_id, runtime_turn_id FROM assistant_watch_occurrences WHERE watch_id=?',
    w1.id,
  );
  assert.equal(occRow.phase, 'settled');
  assert.equal(occRow.usage_state, 'pending', '用量未到账前 usage_state 必须保持 pending');
  assert.equal(occRow.outcome_json, null);
  assert.equal(occRow.usage_json, null);
  assert.equal(occRow.runtime_session_id, capturedSessionId);
  assert.equal(occRow.runtime_turn_id, capturedTurnId);
  assert.equal(svc.repository.getDailyUsageSummary(new Date(nowMs)).proactiveRuns, 1, '到账前汇总仍须保持 1 次预占');

  // 即使推进 30 天执行历史清理，usage_state='pending' 的记录也不得被清除。
  const futureDate = new Date(nowMs + 30 * 24 * 60 * 60_000);
  assert.equal(svc.repository.pruneSettledWatchOccurrences(futureDate), 0, '待记账预占记录严禁被清理');

  // 模拟服务重启，新到期守望仍必须被预算门禁阻断。
  await svc.close();
  store.close();
  store = new Store(home);
  svc = buildSvc();
  assert.equal(svc.repository.getDailyUsageSummary(new Date(nowMs)).proactiveRuns, 1, '重启后预占仍须为 1');
  store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs).toISOString(), w2.id);
  await svc.tickWatches();
  assert.equal(modelStarts, 1, '重启后未到账前仍不得启动第二项');

  // 迟到 task_usage 到达（含后续更高 revision 更新）：原子抵扣预占，总消耗严格为 1 且不双计。
  const obs1 = svc.observeTaskUsage({
    sessionId: capturedSessionId, turnId: capturedTurnId,
    calls: 1, inputTokens: 120, outputTokens: 30, elapsedMs: 80, costUsd: 0.02, revision: 1,
  });
  assert.equal(obs1.recorded, true);
  assert.equal(obs1.kind, 'watch');
  const occAfter = store.get('SELECT usage_state FROM assistant_watch_occurrences WHERE watch_id=?', w1.id);
  assert.equal(occAfter.usage_state, 'recorded', '迟到事件到达后必须原子置为 recorded');

  const obs2 = svc.observeTaskUsage({
    sessionId: capturedSessionId, turnId: capturedTurnId,
    calls: 1, inputTokens: 120, outputTokens: 30, elapsedMs: 80, costUsd: 0.02, revision: 2,
  });
  assert.equal(obs2.recorded, true);
  assert.equal(obs2.kind, 'watch');

  const finalSummary = svc.repository.getDailyUsageSummary(new Date(nowMs));
  assert.equal(finalSummary.proactiveRuns, 1, '抵扣与重复更新后 proactiveRuns 必须保持 1');
  assert.equal(finalSummary.calls, 1, '不得双计 calls');
  assert.equal(finalSummary.inputTokens, 120);
  // 现已完成记账，推进 30 天后可被正常清理。
  assert.equal(svc.repository.pruneSettledWatchOccurrences(futureDate), 1);
});

test('P1-2：full_turn 业务已结算或改名后删除守望，迟到用量事件不丢失、重启不退回且不双计', async t => {
  // 子场景 A：full_turn 已结算但用量未到账 -> 删除守望 -> 重启 -> 投递迟到用量。
  {
    const home = makeTempDir();
    let store = new Store(home);
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    let svc;
    let modelStarts = 0;
    let capturedSessionId = '';
    let capturedTurnId = '';
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });

    const buildSvc = () => new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      fullTurnRunner: async (watch, ctx) => {
        modelStarts += 1;
        const sessionId = svc.ensureHomeTopic().sessionId;
        const turnId = `p1-2-del-turn-${modelStarts}`;
        capturedSessionId = sessionId;
        capturedTurnId = turnId;
        ctx.onRuntimeTurnStarted?.({ sessionId, turnId });
        return {
          status: 'normal',
          matched: false,
          anomaly: false,
          summary: `done-${watch.title}`,
          evidence: { sessionId, turnId },
          usageTrackedByRuntime: true,
        };
      },
    });
    svc = buildSvc();
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 1 });
    const w1 = svc.createWatch({
      kind: 'periodic', title: 'P1-2-to-delete', prompt: 'c1', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn',
      notifyPolicy: 'on_anomaly', idempotencyKey: 'p1-2-del-w1',
    }).watch;
    const w2 = svc.createWatch({
      kind: 'periodic', title: 'P1-2-other', prompt: 'c2', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn',
      notifyPolicy: 'on_anomaly', idempotencyKey: 'p1-2-del-w2',
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs - 1000).toISOString(), w1.id);
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs).toISOString(), w2.id);

    await svc.tickWatches();
    assert.equal(modelStarts, 1);

    // 删除已完成但尚未收到用量的守望。
    svc.deleteWatch(w1.id);
    assert.equal(svc.repository.getWatch(w1.id), null);
    assert.equal(svc.repository.getDailyUsageSummary(new Date(nowMs)).proactiveRuns, 1, '删除待记账守望不得退回当日额度');
    const keptRow = store.get(
      'SELECT phase, usage_state, runtime_session_id, runtime_turn_id FROM assistant_watch_occurrences WHERE watch_id=?',
      w1.id,
    );
    assert.ok(keptRow, '删除守望后待记账轮次绑定记录必须保留');
    assert.equal(keptRow.usage_state, 'pending');
    assert.equal(keptRow.runtime_session_id, capturedSessionId);
    assert.equal(keptRow.runtime_turn_id, capturedTurnId);

    // 重启后 w2 仍不得超额执行。
    await svc.close();
    store.close();
    store = new Store(home);
    svc = buildSvc();
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs).toISOString(), w2.id);
    await svc.tickWatches();
    assert.equal(modelStarts, 1, '删除 w1 并重启后 w2 仍必须被预占阻断');

    // 迟到用量到达：必须准确识别并落账为 watch，不得返回 recorded:false。
    const obs = svc.observeTaskUsage({
      sessionId: capturedSessionId, turnId: capturedTurnId,
      calls: 1, inputTokens: 88, outputTokens: 22, elapsedMs: 60, costUsd: 0.01, revision: 1,
    });
    assert.equal(obs.recorded, true, '删除守望后迟到用量必须被识别并记录');
    assert.equal(obs.kind, 'watch');
    const usageRows = store.all('SELECT kind, turn_id FROM assistant_usage_turns WHERE turn_id=?', capturedTurnId);
    assert.equal(usageRows.length, 1);
    assert.equal(usageRows[0].kind, 'watch');
    const finalSummary = svc.repository.getDailyUsageSummary(new Date(nowMs));
    assert.equal(finalSummary.proactiveRuns, 1);
    assert.equal(finalSummary.calls, 1);
    assert.equal(finalSummary.inputTokens, 88);

    // 记账完成后，超期清理可正常回收该条已删除守望的记录。
    const pruned = svc.repository.pruneSettledWatchOccurrences(new Date(nowMs + 30 * 24 * 60 * 60_000));
    assert.equal(pruned, 1);
    assert.equal(store.get('SELECT COUNT(*) AS n FROM assistant_watch_occurrences WHERE watch_id=?', w1.id).n, 0);
  }

  // 子场景 B：full_turn 运行中改名 -> 业务 abandoned 但用量迟到 -> 不覆盖新配置、不发通知、迟到准确入账 1 次且不双计。
  {
    const home = makeTempDir();
    const store = new Store(home);
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    let svc;
    let releaseTurn = null;
    let turnGate = null;
    let capturedSessionId = '';
    let capturedTurnId = '';
    t.after(async () => {
      releaseTurn?.();
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    svc = new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      fullTurnRunner: async (_watch, ctx) => {
        const sessionId = svc.ensureHomeTopic().sessionId;
        const turnId = 'p1-2-rename-turn-1';
        capturedSessionId = sessionId;
        capturedTurnId = turnId;
        ctx.onRuntimeTurnStarted?.({ sessionId, turnId });
        if (turnGate) await turnGate;
        return {
          status: 'anomaly',
          matched: true,
          anomaly: true,
          summary: 'stale-anomaly',
          evidence: { sessionId, turnId },
          usageTrackedByRuntime: true,
        };
      },
    });
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 1 });
    const w = svc.createWatch({
      kind: 'watch', title: 'P1-2 原标题', prompt: 'c', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn',
      notifyPolicy: 'on_anomaly', idempotencyKey: 'p1-2-rename',
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs).toISOString(), w.id);

    turnGate = new Promise(res => { releaseTurn = res; });
    const tickPromise = svc.tickWatches();
    await new Promise(r => setTimeout(r, 20));
    svc.updateWatch(w.id, { title: 'P1-2 新标题' });
    releaseTurn();
    turnGate = null;
    await tickPromise;

    assert.equal(svc.repository.getWatch(w.id)?.title, 'P1-2 新标题');
    assert.equal(store.get("SELECT COUNT(*) AS n FROM execution_outbox WHERE delivery_kind='notification'").n, 0);
    const occMid = store.get('SELECT phase, usage_state, outcome_json, usage_json FROM assistant_watch_occurrences WHERE watch_id=?', w.id);
    assert.equal(occMid.phase, 'abandoned');
    assert.equal(occMid.usage_state, 'pending', '改名放弃业务结果后仍须保留 pending 等待迟到 task_usage');
    assert.equal(occMid.outcome_json, null);
    assert.equal(occMid.usage_json, null);
    assert.equal(svc.repository.getDailyUsageSummary(new Date(nowMs)).proactiveRuns, 1);

    const obs = svc.observeTaskUsage({
      sessionId: capturedSessionId, turnId: capturedTurnId,
      calls: 1, inputTokens: 50, outputTokens: 10, elapsedMs: 40, costUsd: 0.005, revision: 1,
    });
    assert.equal(obs.recorded, true);
    assert.equal(obs.kind, 'watch');
    assert.equal(svc.repository.getDailyUsageSummary(new Date(nowMs)).proactiveRuns, 1);
    assert.equal(svc.repository.getDailyUsageSummary(new Date(nowMs)).calls, 1);
    assert.equal(svc.repository.pruneSettledWatchOccurrences(new Date(nowMs + 30 * 24 * 60 * 60_000)), 1);
  }
});

test('aaafa29 P1-1 故障恢复：评估写盘失败后恢复缓存保留轮次 ID，不误豁免、待到账不显 $0 且删守望后迟到可入账', async t => {
  // 子场景 A：评估写盘失败触发内存缓存恢复 -> 保持 pending、costIncomplete=true/costUsd=null、删守望后迟到准确入账。
  {
    const home = makeTempDir();
    const store = new Store(home);
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    let svc;
    let modelStarts = 0;
    let failEvalSaveOnce = true;
    let capturedSessionId = '';
    let capturedTurnId = '';
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    svc = new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      fullTurnRunner: async (watch, ctx) => {
        modelStarts += 1;
        const sessionId = svc.ensureHomeTopic().sessionId;
        const turnId = `aaafa29-p1-1-turn-${modelStarts}`;
        capturedSessionId = sessionId;
        capturedTurnId = turnId;
        ctx.onRuntimeTurnStarted?.({ sessionId, turnId });
        // 刻意不填 evidence.turnId，验证即使 outcome 未重复带轮次 ID，仍可从持久绑定/缓存恢复。
        return {
          status: 'normal',
          matched: false,
          anomaly: false,
          summary: `done-${watch.title}`,
          usageTrackedByRuntime: true,
        };
      },
    });
    const origSave = svc.repository.saveWatchOccurrenceEvaluated.bind(svc.repository);
    svc.repository.saveWatchOccurrenceEvaluated = (key, input, d) => {
      if (failEvalSaveOnce) {
        failEvalSaveOnce = false;
        throw new Error('模拟评估落盘短暂失败');
      }
      return origSave(key, input, d);
    };

    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 1 });
    const w1 = svc.createWatch({
      kind: 'periodic', title: 'P1-1R-1', prompt: 'c1', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn',
      notifyPolicy: 'on_anomaly', idempotencyKey: 'aaafa29-p1-1-w1',
    }).watch;
    const w2 = svc.createWatch({
      kind: 'periodic', title: 'P1-1R-2', prompt: 'c2', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn',
      notifyPolicy: 'on_anomaly', idempotencyKey: 'aaafa29-p1-1-w2',
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs - 1000).toISOString(), w1.id);
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs).toISOString(), w2.id);

    await assert.rejects(() => svc.tickWatches(), /模拟评估落盘短暂失败/);
    assert.equal(modelStarts, 1);

    // 故障恢复后再次 tick：从内存缓存恢复结算，绝不得误标 waived 导致第二项越限启动。
    await svc.tickWatches();
    assert.equal(modelStarts, 1, '恢复内存缓存结算后第二项不得超额启动');
    const occRow = store.get(
      'SELECT phase, usage_state, runtime_session_id, runtime_turn_id FROM assistant_watch_occurrences WHERE watch_id=?',
      w1.id,
    );
    assert.equal(occRow.phase, 'settled');
    assert.equal(occRow.usage_state, 'pending', '恢复路径必须保持 usage_state=pending，不得误标 waived');
    assert.equal(occRow.runtime_session_id, capturedSessionId);
    assert.equal(occRow.runtime_turn_id, capturedTurnId);

    const pendingSummary = svc.repository.getDailyUsageSummary(new Date(nowMs));
    assert.equal(pendingSummary.proactiveRuns, 1);
    assert.equal(pendingSummary.costIncomplete, true, '待到账预占缺少成本明细时应标记统计未完成');
    assert.equal(pendingSummary.costUsd, null, '待到账期间不得误显 $0');

    // 删除 w1 后再投递迟到用量，仍须准确识别并抵扣。
    svc.deleteWatch(w1.id);
    assert.equal(svc.repository.getDailyUsageSummary(new Date(nowMs)).proactiveRuns, 1);
    const obs = svc.observeTaskUsage({
      sessionId: capturedSessionId, turnId: capturedTurnId,
      calls: 1, inputTokens: 60, outputTokens: 15, elapsedMs: 45, costUsd: 0.03, revision: 1,
    });
    assert.equal(obs.recorded, true);
    assert.equal(obs.kind, 'watch');
    const finalSummary = svc.repository.getDailyUsageSummary(new Date(nowMs));
    assert.equal(finalSummary.proactiveRuns, 1);
    assert.equal(finalSummary.calls, 1);
    assert.equal(finalSummary.costIncomplete, false);
    assert.equal(finalSummary.costUsd, 0.03);
  }

  // 子场景 B：仅正面确证启动前未执行模型（noModelExecution=true 且无绑定轮次）才允许豁免预占。
  {
    const home = makeTempDir();
    const store = new Store(home);
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    let svc;
    let modelStarts = 0;
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    svc = new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      fullTurnRunner: async (watch) => {
        if (watch.title === '未执行拦截') {
          return {
            status: 'failed', matched: false, anomaly: false,
            error: '引擎不存在', summary: '未启动',
            usageTrackedByRuntime: true, noModelExecution: true,
          };
        }
        modelStarts += 1;
        return { status: 'normal', matched: false, anomaly: false, summary: 'ok', usageTrackedByRuntime: true, noModelExecution: true };
      },
    });
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 1 });
    const wFail = svc.createWatch({
      kind: 'periodic', title: '未执行拦截', prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn',
      notifyPolicy: 'on_anomaly', idempotencyKey: 'aaafa29-waived-1',
    }).watch;
    const wOk = svc.createWatch({
      kind: 'periodic', title: '正常后续', prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn',
      notifyPolicy: 'on_anomaly', idempotencyKey: 'aaafa29-waived-2',
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs - 1000).toISOString(), wFail.id);
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs).toISOString(), wOk.id);
    await svc.tickWatches();
    assert.equal(store.get('SELECT usage_state FROM assistant_watch_occurrences WHERE watch_id=?', wFail.id).usage_state, 'waived');
    assert.equal(modelStarts, 1, '已确证未执行模型的预占豁免后，后续正常任务应允许执行');
  }
});

test('aaafa29 P1-2：用量先到但检查结果未落盘即重启，守望不卡旧时点且兼容历史 usage_recorded 无 outcome 行', async t => {
  // 子场景 A：claimed + 收到 task_usage -> phase 仍为 claimed -> 重启连续两次 tick 推进游标并记录失败、不双计。
  {
    const home = makeTempDir();
    let store = new Store(home);
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    let svc;
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    const buildSvc = () => new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      fullTurnRunner: async () => {
        throw new Error('重启后不应重新调用模型重复探测旧槽位');
      },
    });
    svc = buildSvc();
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 5 });
    const w = svc.createWatch({
      kind: 'periodic', title: 'P1-2R 用量先到', prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn',
      notifyPolicy: 'on_anomaly', idempotencyKey: 'aaafa29-p1-2-a',
    }).watch;
    const due = new Date(nowMs).toISOString();
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', due, w.id);
    const occKey = `watch:${w.id}:${due}:gen0`;
    svc.repository.claimWatchOccurrence({ occurrenceKey: occKey, watchId: w.id, watchRevision: w.revision, scheduledFor: due }, new Date(nowMs));
    svc.repository.bindWatchOccurrenceRuntimeTurn(occKey, topic.sessionId, 'aaafa29-early-usage-turn', new Date(nowMs));

    // 检查结果尚未落盘，真实 task_usage 已先行到达。
    const obs = svc.observeTaskUsage({
      sessionId: topic.sessionId, turnId: 'aaafa29-early-usage-turn',
      calls: 1, inputTokens: 90, outputTokens: 20, elapsedMs: 55, costUsd: 0.015, revision: 1,
    });
    assert.equal(obs.recorded, true);
    assert.equal(obs.kind, 'watch');
    const midOcc = store.get('SELECT phase, usage_state FROM assistant_watch_occurrences WHERE occurrence_key=?', occKey);
    assert.equal(midOcc.phase, 'claimed', '用量事件不得提前推进业务 phase');
    assert.equal(midOcc.usage_state, 'recorded', '用量事件只更新 usage_state=recorded');

    // 模拟崩溃重启（无内存缓存、无 outcome）。
    await svc.close();
    store.close();
    store = new Store(home);
    svc = buildSvc();

    const t1 = await svc.tickWatches();
    assert.equal(t1.failed, 1, '重启后首次 tick 必须走异常恢复记录失败');
    const afterWatch = svc.repository.getWatch(w.id);
    assert.ok(afterWatch.nextDueAt && Date.parse(afterWatch.nextDueAt) > nowMs, '必须推进 nextDueAt 到未来，不得卡在旧时点');
    const failRuns = store.all("SELECT status FROM execution_runs WHERE watch_id=? AND idempotency_key=?", w.id, occKey);
    assert.equal(failRuns.length, 1);
    assert.equal(failRuns[0].status, 'failed');
    const settledOcc = store.get('SELECT phase, usage_state FROM assistant_watch_occurrences WHERE occurrence_key=?', occKey);
    assert.equal(settledOcc.phase, 'settled');
    assert.equal(settledOcc.usage_state, 'recorded');

    const t2 = await svc.tickWatches();
    assert.equal(t2.checked, 0);
    assert.equal(t2.failed, 0);
    assert.equal(svc.repository.getDailyUsageSummary(new Date(nowMs)).proactiveRuns, 1, '不得重复计费');
  }

  // 子场景 B：兼容历史旧库遗留的 phase='usage_recorded' 且 outcome_json=NULL 异常行。
  {
    const home = makeTempDir();
    const store = new Store(home);
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    let svc;
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    svc = new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      fullTurnRunner: async () => { throw new Error('不应重跑旧槽位'); },
    });
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 5 });
    const w = svc.createWatch({
      kind: 'periodic', title: 'P1-2R 历史异常行', prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn',
      notifyPolicy: 'on_anomaly', idempotencyKey: 'aaafa29-p1-2-b',
    }).watch;
    const due = new Date(nowMs).toISOString();
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', due, w.id);
    const occKey = `watch:${w.id}:${due}:gen0`;
    store.run(
      `INSERT INTO assistant_watch_occurrences(
        occurrence_key, watch_id, watch_revision, scheduled_for, phase, usage_state,
        usage_day, usage_timezone, probe_attempts, outcome_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'usage_recorded', 'recorded', '2026-12-29', 'UTC', 1, NULL, ?, ?)`,
      occKey, w.id, w.revision, due, due, due,
    );
    const res = await svc.tickWatches();
    assert.equal(res.failed, 1);
    const afterWatch = svc.repository.getWatch(w.id);
    assert.ok(afterWatch.nextDueAt && Date.parse(afterWatch.nextDueAt) > nowMs);
  }
});

test('L01：默认模型与供应商留空、空白、省略任意顺序及旧库双格式均只创建一个任务，不同非空模型仍独立', async t => {
  const { AssistantToolController } = await import('../src/runtime/assistant-tools.ts');
  const { computeProjectTaskAutoDigest } = await import('../src/storage/personal-assistant-repository.ts');

  const home = makeTempDir();
  let store = new Store(home);
  const wsA = store.createWorkspace({ name: 'L01RepoA', kind: 'coding', rootPath: makeTempDir() });
  const wsB = store.createWorkspace({ name: 'L01RepoB', kind: 'coding', rootPath: makeTempDir() });
  let svc = new PersonalAssistantService({ store });
  let tools = new AssistantToolController(() => svc);
  const topic = svc.ensureHomeTopic();
  svc.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id], permissionCap: 'standard' });

  const reopen = async () => {
    await svc.close();
    store.close();
    store = new Store(home);
    svc = new PersonalAssistantService({ store });
    tools = new AssistantToolController(() => svc);
  };
  t.after(async () => {
    await svc?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(wsA.rootPath);
    removeTempDir(wsB.rootPath);
  });

  // 新库组合：省略 ↔ 空串 ↔ 空白 及相反顺序（先空串后省略），均严格复用同一任务。
  const combos = [
    { turnId: 'l01-model-omit-first', first: {}, second: { modelId: '' }, third: { modelId: '   ' } },
    { turnId: 'l01-model-empty-first', first: { modelId: '' }, second: {}, third: { modelId: '  ' } },
    { turnId: 'l01-provider-omit-first', first: {}, second: { providerId: '' }, third: { providerId: '   ' } },
    { turnId: 'l01-provider-empty-first', first: { providerId: '' }, second: {}, third: { providerId: '  ' } },
    { turnId: 'l01-both-mixed', first: { providerId: '', modelId: '  ' }, second: {}, third: { providerId: ' ', modelId: '' } },
  ];
  for (const c of combos) {
    const title = `L01 任务-${c.turnId}`;
    const r1 = tools.requestProjectTask({ sessionId: topic.sessionId, turnId: c.turnId }, { workspaceId: wsA.id, title, ...c.first });
    assert.equal(r1.status, 'started');
    assert.equal(r1.duplicate, false);

    const r2 = tools.requestProjectTask({ sessionId: topic.sessionId, turnId: c.turnId }, { workspaceId: wsA.id, title, ...c.second });
    assert.equal(r2.status, 'started');
    assert.equal(r2.duplicate, true, `${c.turnId} 第二次调用必须判定重复`);
    assert.equal(r2.taskId, r1.taskId);
    assert.equal(r2.runId, r1.runId);

    const r3 = tools.requestProjectTask({ sessionId: topic.sessionId, turnId: c.turnId }, { workspaceId: wsA.id, title, ...c.third });
    assert.equal(r3.duplicate, true);
    assert.equal(r3.taskId, r1.taskId);

    await reopen();
    const r4 = tools.requestProjectTask({ sessionId: topic.sessionId, turnId: c.turnId }, { workspaceId: wsA.id, title });
    assert.equal(r4.duplicate, true, `${c.turnId} 重启后重放仍必须复用同一任务`);
    assert.equal(r4.taskId, r1.taskId);

    assert.equal(store.get('SELECT COUNT(*) AS n FROM project_tasks WHERE title=?', title).n, 1);
    assert.equal(store.get('SELECT COUNT(*) AS n FROM execution_runs WHERE task_id=?', r1.taskId).n, 1);
    assert.equal(store.get("SELECT COUNT(*) AS n FROM execution_outbox WHERE run_id=? AND delivery_kind='execution'", r1.runId).n, 1);
  }

  // 反例：不同的非空 modelId 或 providerId 必须独立创建任务。
  {
    const turnId = 'l01-distinct-non-empty';
    const title = 'L01 不同非空模型独立';
    const a = tools.requestProjectTask({ sessionId: topic.sessionId, turnId }, { workspaceId: wsA.id, title, modelId: 'model-a', providerId: 'prov-a' });
    const b = tools.requestProjectTask({ sessionId: topic.sessionId, turnId }, { workspaceId: wsA.id, title, modelId: 'model-b', providerId: 'prov-a' });
    const c = tools.requestProjectTask({ sessionId: topic.sessionId, turnId }, { workspaceId: wsA.id, title, modelId: 'model-a', providerId: 'prov-b' });
    assert.notEqual(a.taskId, b.taskId);
    assert.notEqual(a.taskId, c.taskId);
    assert.notEqual(b.taskId, c.taskId);
  }

  // 旧库双格式：两版旧请求均传入 modelId: '' / providerId: ''，载荷未保存空串 -> 升级后直接确认旧卡只复用原任务。
  {
    const turnId = 'l01-legacy-double-empty';
    const title = 'L01 旧库双格式空模型';
    const legacyEmptyDigest = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: '',
      harnessId: null, providerId: '', modelId: '', modelSource: null, reasoning: null,
    });
    const newerTitleDigest = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: title,
      harnessId: null, providerId: '', modelId: '', modelSource: null, reasoning: null,
    });
    const confirmedDraft = svc.createDraft({
      topicId: topic.sessionId, workspaceId: wsA.id, draftKind: 'project_task',
      title, summary: title, payload: { description: title },
      idempotencyKey: `proj:${turnId}:direct:${newerTitleDigest}`,
    }).draft;
    const confirmed = svc.confirmDraft(confirmedDraft.id, { expectedRevision: confirmedDraft.revision, workspaceId: wsA.id });
    store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?', JSON.stringify({ description: title }), confirmedDraft.id);

    const oldPending = svc.createDraft({
      topicId: topic.sessionId, workspaceId: wsA.id, draftKind: 'project_task',
      title, summary: '请选择要执行的目标已授权项目（系统不会默认选第一个项目）',
      payload: { description: '' },
      idempotencyKey: `proj:${turnId}:confirm:${legacyEmptyDigest}`,
    }).draft;
    store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?', JSON.stringify({ description: '' }), oldPending.id);

    const confirmRes = svc.confirmDraft(oldPending.id, { expectedRevision: oldPending.revision, workspaceId: wsA.id });
    assert.equal(confirmRes.duplicate, true, '确认含旧空串模型的等价旧卡必须复用已启动任务');
    assert.equal(confirmRes.taskId, confirmed.taskId);
    assert.equal(store.get('SELECT COUNT(*) AS n FROM project_tasks WHERE title=?', title).n, 1);
  }
});

test('L02：旧版 e6deadd 仅标题记录升级后以 description=title 重放直接复用，不同正文与不同项目仍独立', async t => {
  const { AssistantToolController } = await import('../src/runtime/assistant-tools.ts');
  const { computeProjectTaskAutoDigest } = await import('../src/storage/personal-assistant-repository.ts');

  const home = makeTempDir();
  let store = new Store(home);
  const wsA = store.createWorkspace({ name: 'L02RepoA', kind: 'coding', rootPath: makeTempDir() });
  const wsB = store.createWorkspace({ name: 'L02RepoB', kind: 'coding', rootPath: makeTempDir() });
  let svc = new PersonalAssistantService({ store });
  let tools = new AssistantToolController(() => svc);
  const topic = svc.ensureHomeTopic();
  svc.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id], permissionCap: 'standard' });
  t.after(async () => {
    await svc?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(wsA.rootPath);
    removeTempDir(wsB.rootPath);
  });

  // 子场景 A：仅有 e6deadd 空正文直接执行已启动记录 -> 重放显式填 description=title 必须直接复用。
  {
    const turnId = 'l02-direct-only';
    const title = 'L02 旧直接执行仅标题';
    const emptyDigest = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: '',
      harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
    });
    const oldDraft = svc.createDraft({
      topicId: topic.sessionId, workspaceId: wsA.id, draftKind: 'project_task',
      title, summary: title, payload: { description: '', directExecute: true },
      idempotencyKey: `proj:${turnId}:direct:${emptyDigest}`,
    }).draft;
    const started = svc.confirmDraft(oldDraft.id, { expectedRevision: oldDraft.revision, workspaceId: wsA.id });
    store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?', JSON.stringify({ description: '', directExecute: true }), oldDraft.id);

    const replay = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId },
      { workspaceId: wsA.id, title, description: title },
    );
    assert.equal(replay.status, 'started');
    assert.equal(replay.duplicate, true, '重放时显式传入 description=title 必须命中 e6deadd 旧直接执行记录');
    assert.equal(replay.taskId, started.taskId);
    assert.equal(store.get('SELECT COUNT(*) AS n FROM project_tasks WHERE title=?', title).n, 1);

    // 反例：不同独立正文必须新建独立任务。
    const distinctDesc = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId },
      { workspaceId: wsA.id, title, description: '完全不同的正文要求' },
    );
    assert.equal(distinctDesc.duplicate, false);
    assert.notEqual(distinctDesc.taskId, started.taskId);

    // 反例：不同项目绝不合并（保留 K03 约束）。
    const distinctWs = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId },
      { workspaceId: wsB.id, title, description: title },
    );
    assert.equal(distinctWs.duplicate, false);
    assert.notEqual(distinctWs.taskId, started.taskId);
  }

  // 子场景 B：仅有 e6deadd 待确认记录 -> 重放显式填 description=title 复用该草案而不另起任务。
  {
    const turnId = 'l02-pending-only';
    const title = 'L02 旧待确认仅标题';
    const emptyDigest = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: '',
      harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
    });
    const oldPending = svc.createDraft({
      topicId: topic.sessionId, workspaceId: wsA.id, draftKind: 'project_task',
      title, summary: title, payload: { description: '' },
      idempotencyKey: `proj:${turnId}:confirm:${emptyDigest}`,
    }).draft;
    store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?', JSON.stringify({ description: '' }), oldPending.id);

    const replay = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId },
      { workspaceId: wsA.id, title, description: title },
    );
    assert.equal(replay.status, 'awaiting_confirmation');
    assert.equal(replay.duplicate, true);
    assert.equal(replay.draft.id, oldPending.id);
    assert.equal(store.get('SELECT COUNT(*) AS n FROM project_tasks WHERE title=?', title).n, 0);
  }

  // 子场景 C：旧直接执行与旧待确认并存 -> 重放显式填 description=title 返回已启动任务并收敛旧待确认卡。
  {
    const turnId = 'l02-both-coexist';
    const title = 'L02 双记录并存';
    const emptyDigest = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: '',
      harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
    });
    const directDraft = svc.createDraft({
      topicId: topic.sessionId, workspaceId: wsA.id, draftKind: 'project_task',
      title, summary: title, payload: { description: '', directExecute: true },
      idempotencyKey: `proj:${turnId}:direct:${emptyDigest}`,
    }).draft;
    const started = svc.confirmDraft(directDraft.id, { expectedRevision: directDraft.revision, workspaceId: wsA.id });
    store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?', JSON.stringify({ description: '', directExecute: true }), directDraft.id);

    const pendingDraft = svc.createDraft({
      topicId: topic.sessionId, workspaceId: wsA.id, draftKind: 'project_task',
      title, summary: title, payload: { description: '' },
      idempotencyKey: `proj:${turnId}:confirm:${emptyDigest}`,
    }).draft;
    store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?', JSON.stringify({ description: '' }), pendingDraft.id);

    const replay = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId },
      { workspaceId: wsA.id, title, description: title },
    );
    assert.equal(replay.status, 'started');
    assert.equal(replay.duplicate, true);
    assert.equal(replay.taskId, started.taskId);
    assert.equal(svc.repository.getDraft(pendingDraft.id)?.status, 'cancelled');
    assert.equal(store.get('SELECT COUNT(*) AS n FROM project_tasks WHERE title=?', title).n, 1);
  }
});

test('L03：更新或删除自定义 ACP 引擎后 pause_kind 转为 config_changed，取消或删除队首绝不自动发送后续消息', async t => {
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');
  const { HarnessRegistry } = await import('../src/runtime/harnesses/registry.ts');
  const { NativeAdapter } = await import('../src/runtime/harnesses/native-adapter.ts');
  const { GitCheckpoints } = await import('../src/storage/git-checkpoints.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const { PermissionGate } = await import('../src/runtime/permission-gate.ts');
  const { DatabaseWriter } = await import('../src/storage/database-writer.ts');
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');

  const home = makeTempDir();
  const repoDir = makeTempDir();
  let ac = new AbortController();
  let store = new Store(home);
  let writer = new DatabaseWriter(home);
  const ws = store.createWorkspace({ name: 'L03Repo', kind: 'coding', rootPath: repoDir });
  const adapterRuns = [];
  let resolveMissing = true;
  let forceBusy = false;
  let busySessionId = '';
  let router;
  let queues;
  let pc;
  let assistant;

  const customAcpId = 'acp-custom-l03';
  const buildStack = () => {
    const fakeNativeLoop = { isActive: () => false, run: () => {}, close: async () => {} };
    const nativeAdapter = new NativeAdapter(fakeNativeLoop, store, {
      select: () => ({ id: 'm1', provider: { id: 'p1', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', models: ['m1'] } }),
    });
    const fakeCodex = {
      id: 'codex', kind: 'cli', label: 'Mock Codex L03',
      capabilities: { canBeMaster: true, supportsSteering: false },
      probe: async () => ({ available: true, version: '1.0.0' }),
      run: async (req, callbacks) => {
        adapterRuns.push({ sessionId: req.sessionId, harnessId: 'codex', content: req.input.content });
        callbacks?.delivered?.();
      },
    };
    const fakeAcp = {
      id: customAcpId, kind: 'acp', label: 'Mock ACP L03',
      capabilities: { canBeMaster: true, supportsSteering: false },
      probe: async () => ({ available: true, version: '1.0.0' }),
      run: async (req, callbacks) => {
        adapterRuns.push({ sessionId: req.sessionId, harnessId: customAcpId, content: req.input.content });
        callbacks?.delivered?.();
      },
    };
    const registry = new HarnessRegistry([nativeAdapter, fakeCodex, fakeAcp], () => ({}));
    registry.resolveExecutableAsync = async () => (resolveMissing ? null : process.execPath);
    const publish = (type, data) => {
      if (pc) pc.observeEvent(type, data, { authoritative: true });
    };
    router = new SessionRouter({
      store, writer, native: nativeAdapter, registry,
      checkpoints: new GitCheckpoints(store, home),
      snapshots: new Snapshots(store, home),
      gate: new PermissionGate(store, () => {}),
      publish,
    });
    queues = new MessageQueues({
      store, agent: router, publish, hasPending: () => false, acceptsInstruction: () => false,
      isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
      checkAvailable: () => {}, startWorkflow: async () => {}, startDag: async () => {},
      editDagPrompt: () => {}, cancelQueuedDag: () => {},
      cancelQueuedExecutionRun: (runId, reason) => pc?.cancelQueuedExecutionRun(runId, reason),
    });
    assistant = new PersonalAssistantService({ store, signal: ac.signal });
    pc = new ProjectControlService({
      home, store, writer, agent: router, queues, registry, assistant, publish,
      isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
      signal: ac.signal,
    });
  };
  t.after(async () => {
    ac.abort();
    pc?.dispose();
    await assistant?.close();
    try { await router?.close(); } finally { await writer.close(); }
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(repoDir);
  });

  const fakeHost = {
    encrypt: value => `enc:${value}`,
    decrypt: value => (value.startsWith('enc:') ? value.slice(4) : value),
  };
  store.saveCustomAcpHarness(customAcpId, {
    name: 'L03 自定义 ACP',
    command: 'mock-acp-bin',
    args: ['--mode=a'],
    executablePath: process.execPath,
    defaultModel: 'm1',
  }, fakeHost);
  buildStack();

  // 场景 A：修改自定义 ACP 参数 -> pause_kind='config_changed', pause_item_id=NULL -> 取消/删除队首（含重启）零发送。
  for (const mode of ['cancel', 'remove']) {
    const sess = store.createSession({ workspaceId: ws.id, title: `L03-cfg-${mode}`, harnessId: 'codex', permissionMode: 'standard' });
    const task = await pc.createTask({ workspaceId: ws.id, title: `L03-${mode}`, description: 'd' });
    busySessionId = sess.id;
    forceBusy = true;
    resolveMissing = true;
    await pc.assignTask(task.id, { requestId: `l03-cfg-${mode}`, expectedRevision: task.revision, assigneeKind: 'agent', assigneeId: 'codex', linkedSessionId: sess.id });
    queues.add(sess.id, { content: `L03配置变更后续-${mode}`, harnessId: customAcpId });
    forceBusy = false;

    queues.advance(sess.id, true);
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !queues.get(sess.id).paused) await new Promise(r => setTimeout(r, 15));
    const metaBefore = store.get('SELECT pause_kind, pause_item_id FROM session_queues WHERE session_id=?', sess.id);
    assert.equal(metaBefore.pause_kind, 'head_failure');
    assert.ok(metaBefore.pause_item_id);

    // 更新 ACP 启动参数。
    store.saveCustomAcpHarness(customAcpId, {
      name: 'L03 自定义 ACP',
      command: 'mock-acp-bin',
      args: ['--mode=b', `--v=${mode}`],
      executablePath: process.execPath,
      defaultModel: 'm1',
    }, fakeHost);
    const metaAfter = store.get('SELECT paused, pause_kind, pause_item_id FROM session_queues WHERE session_id=?', sess.id);
    assert.match(metaAfter.paused, /重新确认交接与队列/u);
    assert.equal(metaAfter.pause_kind, 'config_changed');
    assert.equal(metaAfter.pause_item_id, null);

    // 取消或删除队首任务，未确认前后续消息绝不得自动发送。
    const qCur = queues.get(sess.id);
    if (mode === 'cancel') {
      queues.removeExecutionRun(sess.id, pc.repository.taskDetail(task.id).runs[0].id);
    } else {
      queues.edit(sess.id, { op: 'remove', revision: qCur.revision, id: qCur.items[0].id });
    }
    await new Promise(r => setTimeout(r, 50));
    assert.equal(queues.get(sess.id).paused, metaAfter.paused);
    assert.equal(adapterRuns.filter(r => r.sessionId === sess.id).length, 0);
  }

  // 场景 B：删除自定义 ACP 引擎 -> 同样转为 config_changed 并清空 pause_item_id，取消队首与重启均不自动发送。
  {
    const sess = store.createSession({ workspaceId: ws.id, title: 'L03-delete-acp', harnessId: 'codex', permissionMode: 'standard' });
    const task = await pc.createTask({ workspaceId: ws.id, title: 'L03-delete-acp', description: 'd' });
    busySessionId = sess.id;
    forceBusy = true;
    resolveMissing = true;
    await pc.assignTask(task.id, { requestId: 'l03-delete-acp', expectedRevision: task.revision, assigneeKind: 'agent', assigneeId: 'codex', linkedSessionId: sess.id });
    queues.add(sess.id, { content: 'L03删引擎后续', harnessId: customAcpId });
    forceBusy = false;

    queues.advance(sess.id, true);
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !queues.get(sess.id).paused) await new Promise(r => setTimeout(r, 15));

    store.deleteCustomAcpHarness(customAcpId);
    const metaAfter = store.get('SELECT paused, pause_kind, pause_item_id FROM session_queues WHERE session_id=?', sess.id);
    assert.equal(metaAfter.pause_kind, 'config_changed');
    assert.equal(metaAfter.pause_item_id, null);
    queues.removeExecutionRun(sess.id, pc.repository.taskDetail(task.id).runs[0].id);
    await new Promise(r => setTimeout(r, 50));
    assert.equal(queues.get(sess.id).items.length, 1);
    assert.equal(adapterRuns.filter(r => r.sessionId === sess.id).length, 0);
  }

  // 对照：未变更 ACP 配置时，仅由队首失败暂停且移除队首仍能自动恢复普通消息。
  {
    const sess = store.createSession({ workspaceId: ws.id, title: 'L03-control', harnessId: 'codex', permissionMode: 'standard' });
    const task = await pc.createTask({ workspaceId: ws.id, title: 'L03-control', description: 'd' });
    busySessionId = sess.id;
    forceBusy = true;
    resolveMissing = true;
    await pc.assignTask(task.id, { requestId: 'l03-control', expectedRevision: task.revision, assigneeKind: 'agent', assigneeId: 'codex', linkedSessionId: sess.id });
    queues.add(sess.id, { content: 'L03对照普通消息', harnessId: 'codex' });
    forceBusy = false;

    queues.advance(sess.id, true);
    const deadline1 = Date.now() + 2000;
    while (Date.now() < deadline1 && !queues.get(sess.id).paused) await new Promise(r => setTimeout(r, 15));
    resolveMissing = false;
    queues.removeExecutionRun(sess.id, pc.repository.taskDetail(task.id).runs[0].id);
    const deadline2 = Date.now() + 2000;
    while (Date.now() < deadline2 && adapterRuns.filter(r => r.sessionId === sess.id).length === 0) {
      await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(adapterRuns.filter(r => r.sessionId === sess.id).length, 1, '仅由队首失败暂停时移除队首应恢复普通消息');
  }
});

test('L04：从 5b93460 旧表及中间迁移库升级均能回填 evidence 轮次关联，已到账不双计、未到账不丢迟到事件', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const { join } = await import('node:path');

  const buildLegacy5b93460Db = async (scenario) => {
    const home = makeTempDir();
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    const due = new Date(nowMs).toISOString();
    const store0 = new Store(home);
    const svc0 = new PersonalAssistantService({ store: store0, now: () => new Date(nowMs) });
    const topic = svc0.ensureHomeTopic();
    svc0.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 1 });
    const w = svc0.createWatch({
      kind: 'periodic', title: `L04-${scenario}`, prompt: 'check', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn',
      notifyPolicy: 'on_anomaly', idempotencyKey: `l04-${scenario}`,
    }).watch;
    store0.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', due, w.id);
    const occKey = `watch:${w.id}:${due}:gen0`;
    const turnId = `l04-turn-${scenario}`;
    if (scenario === 'already_recorded') {
      svc0.repository.recordUsageTurn({
        sessionId: topic.sessionId,
        turnId,
        kind: 'watch',
        usage: { calls: 1, inputTokens: 100, outputTokens: 20, durationMs: 50, costUsd: 0.01 },
        usageDayOverride: { day: '2026-12-29', timezone: 'UTC' },
      }, new Date(nowMs));
    }
    await svc0.close();
    store0.close();

    // 使用原生 DatabaseSync 将 assistant_watch_occurrences 还原为 5b93460 旧表结构（带 ON DELETE CASCADE、无专用轮次/用量状态列）。
    const dbFile = join(home, 'creaone.sqlite');
    const raw = new DatabaseSync(dbFile);
    raw.exec('DROP TABLE assistant_watch_occurrences;');
    raw.exec(`
      CREATE TABLE assistant_watch_occurrences (
        occurrence_key TEXT PRIMARY KEY,
        watch_id TEXT NOT NULL REFERENCES assistant_watches(id) ON DELETE CASCADE,
        watch_revision INTEGER NOT NULL,
        scheduled_for TEXT NOT NULL,
        phase TEXT NOT NULL CHECK(phase IN ('claimed','evaluated','usage_recorded','settled','abandoned')),
        probe_attempts INTEGER NOT NULL DEFAULT 0,
        observed_at TEXT,
        outcome_json TEXT,
        usage_json TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    raw.prepare(`
      INSERT INTO assistant_watch_occurrences(
        occurrence_key, watch_id, watch_revision, scheduled_for, phase,
        probe_attempts, observed_at, outcome_json, usage_json, last_error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'evaluated', 1, ?, ?, ?, NULL, ?, ?)
    `).run(
      occKey, w.id, w.revision, due, due,
      JSON.stringify({
        status: 'normal', matched: false, anomaly: false, summary: 'legacy-ok',
        evidence: { sessionId: topic.sessionId, turnId },
        usageTrackedByRuntime: true,
      }),
      JSON.stringify({ calls: 1, inputTokens: 100, outputTokens: 20, durationMs: 50, costUsd: 0.01, _usageDay: '2026-12-29', _usageTimezone: 'UTC' }),
      due, due,
    );
    raw.close();
    return { home, nowMs, topicId: topic.sessionId, watchId: w.id, occKey, turnId };
  };

  // 样本 A：升级前真实轮次用量已入账 -> 重开即汇总 1 次、恢复前删除不补写第二笔、二次重启仍为 1 次。
  {
    const fx = await buildLegacy5b93460Db('already_recorded');
    let store = new Store(fx.home);
    let svc = new PersonalAssistantService({ store, now: () => new Date(fx.nowMs) });
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(fx.home);
    });
    const occAfterMig = store.get(
      'SELECT runtime_session_id, runtime_turn_id, usage_state, usage_day FROM assistant_watch_occurrences WHERE occurrence_key=?',
      fx.occKey,
    );
    assert.equal(occAfterMig.runtime_session_id, fx.topicId);
    assert.equal(occAfterMig.runtime_turn_id, fx.turnId);
    assert.equal(occAfterMig.usage_state, 'recorded');
    assert.equal(occAfterMig.usage_day, '2026-12-29');
    assert.equal(svc.repository.getDailyUsageSummary(new Date(fx.nowMs)).proactiveRuns, 1, '已到账旧库升级后首次汇总不得为 2');

    // 首次恢复前删除守望 -> 不得补写第二笔。
    svc.deleteWatch(fx.watchId);
    await svc.tickWatches();
    assert.equal(store.get('SELECT COUNT(*) AS n FROM assistant_usage_turns WHERE turn_id IN (?, ?)', fx.occKey, fx.turnId).n, 1);
    assert.equal(svc.repository.getDailyUsageSummary(new Date(fx.nowMs)).proactiveRuns, 1);

    await svc.close();
    store.close();
    store = new Store(fx.home);
    svc = new PersonalAssistantService({ store, now: () => new Date(fx.nowMs) });
    assert.equal(svc.repository.getDailyUsageSummary(new Date(fx.nowMs)).proactiveRuns, 1);
  }

  // 样本 B：升级前用量尚未到达 -> 重开后保留 pending 与轮次绑定，结算清空 outcome 后迟到事件仍精准入账。
  {
    const fx = await buildLegacy5b93460Db('late_usage');
    let store = new Store(fx.home);
    let svc = new PersonalAssistantService({ store, now: () => new Date(fx.nowMs) });
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(fx.home);
    });
    const occAfterMig = store.get(
      'SELECT runtime_session_id, runtime_turn_id, usage_state FROM assistant_watch_occurrences WHERE occurrence_key=?',
      fx.occKey,
    );
    assert.equal(occAfterMig.runtime_session_id, fx.topicId);
    assert.equal(occAfterMig.runtime_turn_id, fx.turnId);
    assert.equal(occAfterMig.usage_state, 'pending');

    await svc.tickWatches();
    const occSettled = store.get(
      'SELECT phase, usage_state, runtime_session_id, runtime_turn_id FROM assistant_watch_occurrences WHERE occurrence_key=?',
      fx.occKey,
    );
    assert.equal(occSettled.phase, 'settled');
    assert.equal(occSettled.usage_state, 'pending');
    assert.equal(occSettled.runtime_session_id, fx.topicId);
    assert.equal(occSettled.runtime_turn_id, fx.turnId);

    const obs = svc.observeTaskUsage({
      sessionId: fx.topicId, turnId: fx.turnId,
      calls: 1, inputTokens: 77, outputTokens: 11, elapsedMs: 40, costUsd: 0.02, revision: 1,
    });
    assert.equal(obs.recorded, true, '升级后迟到用量事件必须准确入账');
    assert.equal(obs.kind, 'watch');
    assert.equal(store.get('SELECT COUNT(*) AS n FROM assistant_usage_turns WHERE turn_id=?', fx.turnId).n, 1);
    assert.equal(svc.repository.getDailyUsageSummary(new Date(fx.nowMs)).proactiveRuns, 1);

    await svc.close();
    store.close();
    store = new Store(fx.home);
    svc = new PersonalAssistantService({ store, now: () => new Date(fx.nowMs) });
    assert.equal(svc.repository.getDailyUsageSummary(new Date(fx.nowMs)).proactiveRuns, 1);
  }

  // 样本 C：已执行过旧版迁移但 runtime_turn_id 为 NULL、outcome_json 保留 evidence 的中间库 -> 重开幂等回填。
  {
    const fx = await buildLegacy5b93460Db('mid_migrated');
    let store = new Store(fx.home);
    store.run(
      `UPDATE assistant_watch_occurrences SET runtime_session_id=NULL, runtime_turn_id=NULL, usage_state='pending' WHERE occurrence_key=?`,
      fx.occKey,
    );
    store.close();
    store = new Store(fx.home);
    const svc = new PersonalAssistantService({ store, now: () => new Date(fx.nowMs) });
    t.after(async () => {
      await svc.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(fx.home);
    });
    const occBackfilled = store.get(
      'SELECT runtime_session_id, runtime_turn_id, usage_state FROM assistant_watch_occurrences WHERE occurrence_key=?',
      fx.occKey,
    );
    assert.equal(occBackfilled.runtime_session_id, fx.topicId);
    assert.equal(occBackfilled.runtime_turn_id, fx.turnId);
    assert.equal(occBackfilled.usage_state, 'pending');
  }
});

test('L05：真实本地运行时未配置模型启动失败不占额度，配置后可正常检查', { timeout: 60_000 }, async t => {
  const { createKeychain } = await import('../electron/keychain.ts');
  const { DatabaseSync } = await import('node:sqlite');
  const { join } = await import('node:path');
  const { startRuntime } = await import('../src/runtime/server.ts');
  const { startFakeModel } = await import('./fixtures/fake-model.mjs');

  const home = makeTempDir();
  let modelHits = 0;
  const fake = await startFakeModel({
    respond: async ({ write }) => {
      modelHits += 1;
      write({ content: '```json\n{"status":"normal","summary":"模型已就绪"}\n```' }, 'stop');
      return true;
    },
  });

  let rt;
  let db;
  t.after(async () => {
    try { db?.close(); } catch { /* 已关闭 */ }
    await rt?.close();
    await fake.close();
    removeTempDir(home);
  });

  const apiCall = async (method, path, body) => {
    const resp = await fetch(`${rt.config.baseUrl}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${rt.config.token}`,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await resp.text();
    const json = text ? JSON.parse(text) : null;
    assert.ok(resp.ok, `API ${method} ${path} 失败: ${resp.status} ${text}`);
    assert.equal(json.code, 0, `API ${method} ${path} 业务错误: ${JSON.stringify(json)}`);
    return json.data;
  };
  const waitFor = async (predicate, label, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail(`等待超时：${label}`);
  };

  rt = await startRuntime({ host: createKeychain(), home });
  db = new DatabaseSync(join(home, 'creaone.sqlite'));
  const profile = await apiCall('GET', '/assistant/profile');
  assert.ok(profile.id);
  await apiCall('PATCH', '/assistant/profile', {
    proactiveEnabled: true,
    proactiveDailyCap: 1,
    defaultHarnessId: 'creaone-native',
  });
  const watch1 = (await apiCall('POST', '/assistant/watches', {
    kind: 'periodic',
    title: 'L05 未配模型检查',
    prompt: '检查状态',
    rule: { scheduleType: 'interval', everyMinutes: 10 },
    checkMode: 'full_turn',
    notifyPolicy: 'on_anomaly',
    idempotencyKey: 'l05-w1',
  })).watch;
  const pastDue = new Date(Date.now() - 10_000).toISOString();
  db.prepare('UPDATE assistant_watches SET next_due_at=? WHERE id=?').run(pastDue, watch1.id);
  // 重启运行时触发真实调度器消费到期守望（不依赖私有路由）。
  db.close();
  await rt.close();
  rt = await startRuntime({ host: createKeychain(), home });
  db = new DatabaseSync(join(home, 'creaone.sqlite'));
  await waitFor(() => Boolean(db.prepare('SELECT usage_state FROM assistant_watch_occurrences WHERE watch_id=?').get(watch1.id)), 'w1 落库');
  await waitFor(() => db.prepare('SELECT usage_state FROM assistant_watch_occurrences WHERE watch_id=?').get(watch1.id)?.usage_state === 'waived', 'w1 豁免预占');

  assert.equal(modelHits, 0, '未配置模型时不应发起任何模型请求');
  const sumAfterFail = await apiCall('GET', '/assistant/usage');
  assert.equal(sumAfterFail.calls, 0, '未配置模型启动失败不得占用调用次数');
  assert.equal(sumAfterFail.proactiveRuns, 0, '未配置模型启动失败不得占用主动检查额度');
  const occ1 = db.prepare('SELECT usage_state, runtime_turn_id FROM assistant_watch_occurrences WHERE watch_id=?').get(watch1.id);
  assert.equal(occ1.usage_state, 'waived');
  assert.equal(occ1.runtime_turn_id, null);

  // 配置本地模拟模型后重启运行时，第二项到期应正常执行而不是 budget_blocked。
  await apiCall('POST', '/models', {
    name: 'L05Mock',
    apiType: 'openai-compatible',
    baseUrl: fake.baseUrl,
    apiKey: 'smoke-secret',
    models: ['primary'],
    isDefault: true,
  });
  await apiCall('PATCH', '/assistant/profile', {
    defaultHarnessId: 'creaone-native',
    defaultModelId: 'primary',
  });
  const watch2 = (await apiCall('POST', '/assistant/watches', {
    kind: 'periodic',
    title: 'L05 已配模型检查',
    prompt: '检查状态',
    rule: { scheduleType: 'interval', everyMinutes: 10 },
    checkMode: 'full_turn',
    notifyPolicy: 'on_anomaly',
    idempotencyKey: 'l05-w2',
  })).watch;
  db.prepare('UPDATE assistant_watches SET next_due_at=? WHERE id=?').run(new Date(Date.now() - 10_000).toISOString(), watch2.id);
  db.close();
  await rt.close();
  rt = await startRuntime({ host: createKeychain(), home });
  db = new DatabaseSync(join(home, 'creaone.sqlite'));
  await waitFor(() => {
    const row = db.prepare('SELECT last_result_json FROM assistant_watches WHERE id=?').get(watch2.id);
    return Boolean(row?.last_result_json);
  }, 'w2 结果落盘', 5_000).catch(() => {});
  const debugW2 = db.prepare('SELECT last_result_json, next_due_at, enabled FROM assistant_watches WHERE id=?').get(watch2.id);
  const debugOcc2 = db.prepare('SELECT phase, usage_state, last_error, runtime_turn_id FROM assistant_watch_occurrences WHERE watch_id=?').all(watch2.id);
  const debugRuns2 = db.prepare('SELECT * FROM execution_runs WHERE watch_id=?').all(watch2.id);
  assert.ok(
    debugW2?.last_result_json && String(debugW2.last_result_json).includes('模型已就绪'),
    `w2 未得出预期结论: w2=${JSON.stringify(debugW2)} occ2=${JSON.stringify(debugOcc2)} runs2=${JSON.stringify(debugRuns2)} modelHits=${modelHits}`,
  );
  assert.ok(modelHits >= 1, '配置模型并重启后，第二项应正常发起模型请求');
  const sumAfterOk = await apiCall('GET', '/assistant/usage');
  assert.equal(sumAfterOk.proactiveRuns, 1);
});

test('L06：跨午夜与中途变更时区时，无论用量先到或结果先到，两天汇总与次日检查资格完全一致', async t => {
  for (const scenario of ['midnight_utc', 'timezone_change']) {
    const outcomes = [];
    for (const order of ['usage_first', 'result_first']) {
      const home = makeTempDir();
      let store = new Store(home);
      let currentMs = Date.parse('2026-12-28T23:59:59.000Z');
      let svc;
      const runTurnId = `l06-${scenario}-${order}`;
      t.after(async () => {
        await svc?.close();
        try { store.close(); } catch { /* 已关闭 */ }
        removeTempDir(home);
      });
      const buildSvc = () => new PersonalAssistantService({
        store,
        now: () => new Date(currentMs),
        fullTurnRunner: async (_watch, ctx) => {
          const sessionId = svc.ensureHomeTopic().sessionId;
          ctx.onRuntimeTurnStarted?.({ sessionId, turnId: runTurnId });
          // 跨过午夜（2026-12-29T00:00:01Z），并按场景模拟中途改时区。
          currentMs = Date.parse('2026-12-29T00:00:01.000Z');
          if (scenario === 'timezone_change') {
            svc.updateProfile({ timezone: 'Asia/Shanghai' });
          }
          if (order === 'usage_first') {
            svc.observeTaskUsage({
              sessionId, turnId: runTurnId,
              calls: 1, inputTokens: 100, outputTokens: 20, elapsedMs: 50, costUsd: 0.01, revision: 1,
            });
          }
          return {
            status: 'normal', matched: false, anomaly: false, summary: 'cross-midnight',
            evidence: { sessionId, turnId: runTurnId },
            usageTrackedByRuntime: true,
          };
        },
      });
      svc = buildSvc();
      const topic = svc.ensureHomeTopic();
      svc.updateProfile({ timezone: 'UTC', proactiveEnabled: true, proactiveDailyCap: 1 });
      const w = svc.createWatch({
        kind: 'periodic', title: `L06-${scenario}-${order}`, prompt: 'p', originTopicId: topic.sessionId,
        rule: { scheduleType: 'interval', everyMinutes: 60 }, checkMode: 'full_turn',
        notifyPolicy: 'on_anomaly', idempotencyKey: `l06-${scenario}-${order}`,
      }).watch;
      store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(currentMs).toISOString(), w.id);
      await svc.tickWatches();
      if (order === 'result_first') {
        svc.observeTaskUsage({
          sessionId: topic.sessionId, turnId: runTurnId,
          calls: 1, inputTokens: 100, outputTokens: 20, elapsedMs: 50, costUsd: 0.01, revision: 1,
        });
      }
      const usageRow = store.get('SELECT usage_day, usage_timezone FROM assistant_usage_turns WHERE turn_id=?', runTurnId);
      const occRow = store.get('SELECT usage_day, usage_timezone, usage_state FROM assistant_watch_occurrences WHERE watch_id=?', w.id);
      assert.equal(usageRow.usage_day, occRow.usage_day, '用量表统计日必须与守望槽位冻结日一致');
      assert.equal(usageRow.usage_timezone, occRow.usage_timezone, '用量表时区必须与守望槽位冻结时区一致');

      // 恢复到同一评估时区对比两天汇总与次日检查资格。
      await svc.close();
      store.close();
      store = new Store(home);
      svc = buildSvc();
      svc.updateProfile({ timezone: 'UTC' });
      const d28 = svc.repository.getDailyUsageSummary(new Date('2026-12-28T12:00:00.000Z'));
      const d29 = svc.repository.getDailyUsageSummary(new Date('2026-12-29T12:00:00.000Z'));
      const can29 = svc.canRunProactive('watch', new Date('2026-12-29T12:00:00.000Z')).allowed;
      outcomes.push({ usageDay: usageRow.usage_day, d28: d28.proactiveRuns, d29: d29.proactiveRuns, can29 });
    }
    assert.deepEqual(outcomes[0], outcomes[1], `${scenario} 下交换事件顺序，两天汇总与次日检查资格必须完全一致`);
  }
});

test('L07：内置引擎带 Git 工作树任务出队启动时必须实时发布 user_message，校验失败时持久化与发布均为 0', async t => {
  const { execFileSync } = await import('node:child_process');
  const { rmSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { AgentLoop } = await import('../src/runtime/agent-loop.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');
  const { HarnessRegistry } = await import('../src/runtime/harnesses/registry.ts');
  const { NativeAdapter } = await import('../src/runtime/harnesses/native-adapter.ts');
  const { GitCheckpoints } = await import('../src/storage/git-checkpoints.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const { PermissionGate } = await import('../src/runtime/permission-gate.ts');
  const { DatabaseWriter } = await import('../src/storage/database-writer.ts');
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');

  const home = makeTempDir();
  const repoDir = makeTempDir();
  const ac = new AbortController();
  const store = new Store(home);
  const writer = new DatabaseWriter(home);
  writeFileSync(join(repoDir, 'l07.txt'), 'v1\n');
  execFileSync('git', ['-C', repoDir, 'init', '-q']);
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, '-c', 'user.name=T', '-c', 'user.email=t@t.local', 'commit', '-qm', 'init']);
  const commit1 = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const ws = store.createWorkspace({ name: 'L07Repo', kind: 'coding', rootPath: repoDir });

  const publishedUserMsgs = [];
  let releaseModel = null;
  let modelGate = null;
  let pc;
  let router;
  let queues;
  let assistant;

  const publish = (type, data) => {
    if (type === 'user_message') publishedUserMsgs.push({ sessionId: data.sessionId, content: data.payload?.content });
    if (pc) pc.observeEvent(type, data, { authoritative: true });
  };
  const { MockLanguageModelV3, simulateReadableStream } = await import('ai/test');
  const modelSelection = {
    id: 'm1',
    provider: { id: 'p1', name: 'P1', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', models: ['m1'] },
  };
  const mockModel = new MockLanguageModelV3({
    modelId: 'm1',
    doStream: async () => {
      if (modelGate) await modelGate;
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 'l07-ans' },
            { type: 'text-delta', id: 'l07-ans', delta: 'done' },
            { type: 'text-end', id: 'l07-ans' },
            { type: 'finish', finishReason: { unified: 'stop' }, usage: { inputTokens: { total: 5 }, outputTokens: { total: 2 } } },
          ],
        }),
      };
    },
  });
  const fakeModels = {
    select: () => modelSelection,
    contextWindow: () => 128_000,
    maxOutputTokens: () => 4096,
    utility: () => modelSelection,
    resolveUtility: () => ({ selection: modelSelection, availability: 'ready', detail: 'ok' }),
    connect: () => mockModel,
  };
  const loop = new AgentLoop(
    store,
    new Snapshots(store, home),
    fakeModels,
    publish,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    writer,
  );
  const nativeAdapter = new NativeAdapter(loop, store, fakeModels);
  const registry = new HarnessRegistry([nativeAdapter], () => ({}));
  router = new SessionRouter({
    store, writer, native: nativeAdapter, registry,
    checkpoints: new GitCheckpoints(store, home),
    snapshots: new Snapshots(store, home),
    gate: new PermissionGate(store, () => {}),
    publish,
  });
  let forceBusy = false;
  let busySessionId = '';
  queues = new MessageQueues({
    store, agent: router, publish, hasPending: () => false, acceptsInstruction: () => false,
    isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
    checkAvailable: () => {}, startWorkflow: async () => {}, startDag: async () => {},
    editDagPrompt: () => {}, cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: (runId, reason) => pc?.cancelQueuedExecutionRun(runId, reason),
  });
  assistant = new PersonalAssistantService({ store, signal: ac.signal });
  pc = new ProjectControlService({
    home, store, writer, agent: router, queues, registry, assistant, publish,
    isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
    signal: ac.signal,
  });

  t.after(async () => {
    releaseModel?.();
    ac.abort();
    pc?.dispose();
    await assistant?.close();
    try { await router?.close(); } finally { await writer.close(); }
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(repoDir);
  });

  // 场景 1：带 Git 工作树的内置引擎任务出队 -> DB 1 条且实时发布 1 条。
  {
    const sess = store.createSession({ workspaceId: ws.id, title: 'L07-wt', harnessId: 'creaone-native', permissionMode: 'standard' });
    const task = await pc.createTask({ workspaceId: ws.id, title: 'L07 有工作树', description: 'check' });
    store.run("UPDATE project_tasks SET status='failed' WHERE id=?", task.id);
    busySessionId = sess.id;
    forceBusy = true;
    await pc.verifyTask(task.id, {
      requestId: 'l07-with-wt',
      expectedRevision: pc.repository.task(task.id).revision,
      targetSha: commit1,
      assigneeKind: 'agent',
      assigneeId: 'creaone-native',
      linkedSessionId: sess.id,
      harnessId: 'creaone-native',
    });
    forceBusy = false;
    modelGate = new Promise(res => { releaseModel = res; });
    queues.advance(sess.id, true);
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline && publishedUserMsgs.filter(m => m.sessionId === sess.id).length === 0) {
      await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(store.get("SELECT COUNT(*) AS n FROM events WHERE session_id=? AND type='user_message'", sess.id).n, 1);
    assert.equal(publishedUserMsgs.filter(m => m.sessionId === sess.id).length, 1, '带工作树的内置引擎异步分支必须发布 user_message');
    releaseModel();
    modelGate = null;
    while (Date.now() < deadline + 2000 && router.isActive(sess.id)) await new Promise(r => setTimeout(r, 15));
  }

  // 场景 2：无工作树对照组 -> DB 1 条且实时发布 1 条。
  {
    const sess = store.createSession({ workspaceId: ws.id, title: 'L07-no-wt', harnessId: 'creaone-native', permissionMode: 'standard' });
    const task = await pc.createTask({ workspaceId: ws.id, title: 'L07 无工作树', description: 'check' });
    busySessionId = sess.id;
    forceBusy = true;
    await pc.assignTask(task.id, {
      requestId: 'l07-no-wt',
      expectedRevision: task.revision,
      assigneeKind: 'agent',
      assigneeId: 'creaone-native',
      linkedSessionId: sess.id,
      harnessId: 'creaone-native',
    });
    forceBusy = false;
    modelGate = new Promise(res => { releaseModel = res; });
    queues.advance(sess.id, true);
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline && publishedUserMsgs.filter(m => m.sessionId === sess.id).length === 0) {
      await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(store.get("SELECT COUNT(*) AS n FROM events WHERE session_id=? AND type='user_message'", sess.id).n, 1);
    assert.equal(publishedUserMsgs.filter(m => m.sessionId === sess.id).length, 1);
    releaseModel();
    modelGate = null;
    while (Date.now() < deadline + 2000 && router.isActive(sess.id)) await new Promise(r => setTimeout(r, 15));
  }

  // 场景 3：工作树目录丢失导致校验失败 -> 持久化 0 条、发布 0 条。
  {
    const sess = store.createSession({ workspaceId: ws.id, title: 'L07-fail', harnessId: 'creaone-native', permissionMode: 'standard' });
    const task = await pc.createTask({ workspaceId: ws.id, title: 'L07 校验失败', description: 'check' });
    store.run("UPDATE project_tasks SET status='failed' WHERE id=?", task.id);
    busySessionId = sess.id;
    forceBusy = true;
    await pc.verifyTask(task.id, {
      requestId: 'l07-fail-wt',
      expectedRevision: pc.repository.task(task.id).revision,
      targetSha: commit1,
      assigneeKind: 'agent',
      assigneeId: 'creaone-native',
      linkedSessionId: sess.id,
      harnessId: 'creaone-native',
    });
    forceBusy = false;
    const run = pc.repository.taskDetail(task.id).runs[0];
    rmSync(run.worktreePath, { recursive: true, force: true });
    queues.advance(sess.id, true);
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline && !queues.get(sess.id).paused) await new Promise(r => setTimeout(r, 15));
    assert.equal(store.get("SELECT COUNT(*) AS n FROM events WHERE session_id=? AND type='user_message'", sess.id).n, 0);
    assert.equal(publishedUserMsgs.filter(m => m.sessionId === sess.id).length, 0);
  }
});

test('L08：重启清理临时工作树失败时必须保留数据库路径，解除故障后可重试清理干净，目录已消失时清除 Git 登记', async t => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync, rmSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');
  const { HarnessRegistry } = await import('../src/runtime/harnesses/registry.ts');
  const { NativeAdapter } = await import('../src/runtime/harnesses/native-adapter.ts');
  const { GitCheckpoints } = await import('../src/storage/git-checkpoints.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const { PermissionGate } = await import('../src/runtime/permission-gate.ts');
  const { DatabaseWriter } = await import('../src/storage/database-writer.ts');

  const home = makeTempDir();
  const repoDir = makeTempDir();
  let ac = new AbortController();
  let store = new Store(home);
  let writer = new DatabaseWriter(home);
  writeFileSync(join(repoDir, 'l08.txt'), 'v1\n');
  execFileSync('git', ['-C', repoDir, 'init', '-q']);
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, '-c', 'user.name=T', '-c', 'user.email=t@t.local', 'commit', '-qm', 'init']);
  const commit1 = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const ws = store.createWorkspace({ name: 'L08Repo', kind: 'coding', rootPath: repoDir });

  let pc;
  let router;
  let queues;
  let assistant;
  let failRemove = true;
  let forceBusy = false;
  let busySessionId = '';

  const buildStack = () => {
    const fakeNativeLoop = { isActive: () => false, run: () => {}, close: async () => {} };
    const nativeAdapter = new NativeAdapter(fakeNativeLoop, store, {
      select: () => ({ id: 'm1', provider: { id: 'p1', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', models: ['m1'] } }),
    });
    const registry = new HarnessRegistry([nativeAdapter], () => ({}));
    const publish = (type, data) => { if (pc) pc.observeEvent(type, data, { authoritative: true }); };
    router = new SessionRouter({
      store, writer, native: nativeAdapter, registry,
      checkpoints: new GitCheckpoints(store, home),
      snapshots: new Snapshots(store, home),
      gate: new PermissionGate(store, () => {}),
      publish,
    });
    queues = new MessageQueues({
      store, agent: router, publish, hasPending: () => false, acceptsInstruction: () => false,
      isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
      checkAvailable: () => {}, startWorkflow: async () => {}, startDag: async () => {},
      editDagPrompt: () => {}, cancelQueuedDag: () => {},
      cancelQueuedExecutionRun: (runId, reason) => pc?.cancelQueuedExecutionRun(runId, reason),
    });
    assistant = new PersonalAssistantService({ store, signal: ac.signal });
    pc = new ProjectControlService({
      home, store, writer, agent: router, queues, registry, assistant, publish,
      isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
      signal: ac.signal,
    });
    const origRemove = pc.worktrees.removeWorktree.bind(pc.worktrees);
    pc.worktrees.removeWorktree = async (repo, wtPath, branch) => {
      if (failRemove) throw new Error('EBUSY: 模拟目录被占用');
      return origRemove(repo, wtPath, branch);
    };
  };
  const restartStack = async () => {
    pc.dispose();
    await assistant.close();
    await router.close();
    await writer.close();
    store.close();
    ac = new AbortController();
    store = new Store(home);
    writer = new DatabaseWriter(home);
    buildStack();
  };
  t.after(async () => {
    ac.abort();
    pc?.dispose();
    await assistant?.close();
    try { await router?.close(); } finally { await writer.close(); }
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(repoDir);
  });

  buildStack();
  // 1) 运行中中断工作树（临时故障失败保留路径，解除后重启清理完成）
  const sess1 = store.createSession({ workspaceId: ws.id, title: 'L08-busy', harnessId: 'creaone-native', permissionMode: 'standard' });
  const t1 = await pc.createTask({ workspaceId: ws.id, title: 'L08 占用故障', description: 'verify' });
  store.run("UPDATE project_tasks SET status='failed' WHERE id=?", t1.id);
  busySessionId = sess1.id;
  forceBusy = true;
  await pc.verifyTask(t1.id, {
    requestId: 'l08-busy', expectedRevision: pc.repository.task(t1.id).revision,
    targetSha: commit1, assigneeKind: 'agent', assigneeId: 'creaone-native', linkedSessionId: sess1.id, harnessId: 'creaone-native',
  });
  forceBusy = false;
  const run1 = pc.repository.taskDetail(t1.id).runs[0];
  const wt1 = run1.worktreePath;
  store.run("UPDATE execution_runs SET status='running', turn_id='l08-t1', worktree_ephemeral=1 WHERE id=?", run1.id);
  store.run("UPDATE session_queues SET items_json='[]', item_count=0, paused=NULL WHERE session_id=?", sess1.id);

  // 2) 目录已被外部删除但 Git 仍留 prunable 登记
  const sess2 = store.createSession({ workspaceId: ws.id, title: 'L08-gone', harnessId: 'creaone-native', permissionMode: 'standard' });
  const t2 = await pc.createTask({ workspaceId: ws.id, title: 'L08 目录消失', description: 'verify' });
  store.run("UPDATE project_tasks SET status='failed' WHERE id=?", t2.id);
  busySessionId = sess2.id;
  forceBusy = true;
  await pc.verifyTask(t2.id, {
    requestId: 'l08-gone', expectedRevision: pc.repository.task(t2.id).revision,
    targetSha: commit1, assigneeKind: 'agent', assigneeId: 'creaone-native', linkedSessionId: sess2.id, harnessId: 'creaone-native',
  });
  forceBusy = false;
  const run2 = pc.repository.taskDetail(t2.id).runs[0];
  const wt2 = run2.worktreePath;
  store.run("UPDATE execution_runs SET status='running', turn_id='l08-t2', worktree_ephemeral=1 WHERE id=?", run2.id);
  store.run("UPDATE session_queues SET items_json='[]', item_count=0, paused=NULL WHERE session_id=?", sess2.id);
  rmSync(wt2, { recursive: true, force: true });

  // 3) 排队中任务工作树不得被误删
  const sess3 = store.createSession({ workspaceId: ws.id, title: 'L08-queued', harnessId: 'creaone-native', permissionMode: 'standard' });
  const t3 = await pc.createTask({ workspaceId: ws.id, title: 'L08 排队保留', description: 'verify' });
  store.run("UPDATE project_tasks SET status='failed' WHERE id=?", t3.id);
  queues.add(sess3.id, { content: 'blocker', harnessId: 'creaone-native' });
  queues.pause(sess3.id, '已手动暂停');
  await pc.verifyTask(t3.id, {
    requestId: 'l08-queued', expectedRevision: pc.repository.task(t3.id).revision,
    targetSha: commit1, assigneeKind: 'agent', assigneeId: 'creaone-native', linkedSessionId: sess3.id, harnessId: 'creaone-native',
  });
  const run3 = pc.repository.taskDetail(t3.id).runs[0];
  const wt3 = run3.worktreePath;

  // 首次重启（删除失败）：wt1 路径必须保留，目录与 Git 登记仍在。
  failRemove = true;
  await restartStack();
  await pc.start();
  const afterFail1 = pc.repository.run(run1.id);
  assert.equal(afterFail1.status, 'interrupted');
  assert.equal(afterFail1.worktreePath, wt1, '清理失败时严禁清空数据库 worktree_path');
  assert.equal(existsSync(wt1), true);
  assert.equal(pc.repository.run(run2.id).worktreePath, wt2, '清理失败时 wt2 路径同样须保留');
  assert.equal(existsSync(wt3), true);

  // 解除故障再次重启：wt1 与 wt2（含 prunable Git 登记）均彻底清理且路径清空；排队中 wt3 保留。
  failRemove = false;
  await restartStack();
  await pc.start();
  assert.equal(pc.repository.run(run1.id).worktreePath, null);
  assert.equal(existsSync(wt1), false);
  assert.equal(pc.repository.run(run2.id).worktreePath, null);
  assert.equal(hasRegisteredWorktree(repoDir, wt1), false);
  assert.equal(hasRegisteredWorktree(repoDir, wt2), false);
  assert.equal(existsSync(wt3), true);
  assert.equal(pc.repository.run(run3.id).worktreePath, wt3);
});

test('M01：连续升级中历史矛盾 _originWorkspaceId 旧卡按自动键唯一反证，不重复执行也不误报 40901，无法判定则阻断', async t => {
  const { AssistantToolController } = await import('../src/runtime/assistant-tools.ts');
  const { computeProjectTaskAutoDigest } = await import('../src/storage/personal-assistant-repository.ts');

  const home = makeTempDir();
  let store = new Store(home);
  const wsA = store.createWorkspace({ name: 'M01RepoA', kind: 'coding', rootPath: makeTempDir() });
  const wsB = store.createWorkspace({ name: 'M01RepoB', kind: 'coding', rootPath: makeTempDir() });
  let svc = new PersonalAssistantService({ store });
  let tools = new AssistantToolController(() => svc);
  const topic = svc.ensureHomeTopic();

  const reopen = async () => {
    await svc.close();
    store.close();
    store = new Store(home);
    svc = new PersonalAssistantService({ store });
    tools = new AssistantToolController(() => svc);
  };
  t.after(async () => {
    await svc?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(wsA.rootPath);
    removeTempDir(wsB.rootPath);
  });

  // 场景 1 & 2：模拟 b35cd2f 生成未授权项目 A 的两张卡（省略模型 vs modelId:""）-> 授权 A ->
  // 模拟 5b93460 确认第一张到 A 并在载荷误写入矛盾的 _originWorkspaceId: null -> 升级后确认第二张（正反序均只启动 1 次）。
  for (const order of ['first_then_second', 'second_then_first']) {
    const turnId = `m01-triple-${order}`;
    const title = `M01 连续升级-${order}`;
    const digestOmit = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: title,
      harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
    });
    const digestEmpty = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: title,
      harnessId: null, providerId: null, modelId: '', modelSource: null, reasoning: null,
    });
    svc.updateProfile({ authorizedWorkspaceIds: [], permissionCap: 'standard' });
    const card1 = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '目标项目未获授权，请先核对授权范围',
      payload: { description: title }, idempotencyKey: `proj:${turnId}:confirm:${digestOmit}`,
    }).draft;
    const card2 = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '目标项目未获授权，请先核对授权范围',
      payload: { description: title }, idempotencyKey: `proj:${turnId}:confirm:${digestEmpty}`,
    }).draft;
    store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?', JSON.stringify({ description: title }), card1.id);
    store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?', JSON.stringify({ description: title }), card2.id);

    svc.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id], permissionCap: 'standard' });
    const firstCard = order === 'first_then_second' ? card1 : card2;
    const secondCard = order === 'first_then_second' ? card2 : card1;
    const confirmed = svc.confirmDraft(firstCard.id, { expectedRevision: firstCard.revision, workspaceId: wsA.id });
    // 精确复现 5b93460 确认后的污染状态：workspace_id=A 但 payload._originWorkspaceId=null。
    const pollutedPayload = { ...confirmed.draft.payload, _originWorkspaceId: null };
    store.run('UPDATE assistant_action_drafts SET workspace_id=?, payload_json=? WHERE id=?',
      wsA.id, JSON.stringify(pollutedPayload), firstCard.id);

    await reopen();
    const secondRes = svc.confirmDraft(secondCard.id, { expectedRevision: secondCard.revision, workspaceId: wsA.id });
    assert.equal(secondRes.duplicate, true, `${order} 第二张旧卡确认必须复用第一张已启动任务`);
    assert.equal(secondRes.taskId, confirmed.taskId);
    assert.equal(store.get('SELECT COUNT(*) AS n FROM project_tasks WHERE title=?', title).n, 1);
    assert.equal(store.get('SELECT COUNT(*) AS n FROM execution_runs WHERE task_id=?', confirmed.taskId).n, 1);
    assert.equal(store.get("SELECT COUNT(*) AS n FROM execution_outbox WHERE run_id=? AND delivery_kind='execution'", confirmed.runId).n, 1);

    // 原请求重放指定 A 同样精准命中而不报 40901。
    const replay = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId },
      { workspaceId: wsA.id, title },
    );
    assert.equal(replay.duplicate, true);
    assert.equal(replay.taskId, confirmed.taskId);
  }

  // 场景 3：矛盾记录且无法唯一反证原项目（如原项目 C 已被删除）-> 确认与重放均抛 40901 阻断自动重复执行。
  {
    const turnId = 'm01-unprovable';
    const title = 'M01 无法唯一核实原项目';
    const deletedWsId = 'ws-already-deleted-m01';
    const digestDeleted = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: deletedWsId, title, description: title,
      harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
    });
    const pollutedCard = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '目标项目未获授权，请先核对授权范围',
      payload: { description: title }, idempotencyKey: `proj:${turnId}:confirm:${digestDeleted}`,
    }).draft;
    store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?',
      JSON.stringify({ description: title, _originWorkspaceId: null }), pollutedCard.id);

    assert.throws(
      () => svc.confirmDraft(pollutedCard.id, { expectedRevision: pollutedCard.revision, workspaceId: wsA.id }),
      err => err?.code === 40901,
      '无法唯一证明原项目的矛盾记录必须阻断自动确认',
    );
  }
});

test('M02 & M06 & M07：定向清理不注销同仓离线/锁定工作树、原仓离线保留路径、不误删占位分支 creaone/wt/0', async t => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync, renameSync, rmSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');
  const { HarnessRegistry } = await import('../src/runtime/harnesses/registry.ts');
  const { NativeAdapter } = await import('../src/runtime/harnesses/native-adapter.ts');
  const { GitCheckpoints } = await import('../src/storage/git-checkpoints.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const { PermissionGate } = await import('../src/runtime/permission-gate.ts');
  const { DatabaseWriter } = await import('../src/storage/database-writer.ts');

  const home = makeTempDir();
  const repoParent = makeTempDir();
  const repoDir = join(repoParent, 'repo');
  const repoOfflineDir = join(repoParent, 'repo-offline');
  const otherRepoDir = makeTempDir();
  const userOnlineDir = join(makeTempDir(), 'wt-online');
  const userOfflineOrigDir = join(makeTempDir(), 'wt-offline');
  const userOfflineMovedDir = `${userOfflineOrigDir}-unmounted`;
  const userLockedDir = join(makeTempDir(), 'wt-locked');

  let ac = new AbortController();
  let store = new Store(home);
  let writer = new DatabaseWriter(home);
  let pc;
  let router;
  let queues;
  let assistant;
  let forceBusy = false;
  let busySessionId = '';

  t.after(async () => {
    try { if (!existsSync(repoDir) && existsSync(repoOfflineDir)) renameSync(repoOfflineDir, repoDir); } catch { /* 清理恢复 */ }
    try { if (!existsSync(userOfflineOrigDir) && existsSync(userOfflineMovedDir)) renameSync(userOfflineMovedDir, userOfflineOrigDir); } catch { /* 清理恢复 */ }
    ac.abort();
    pc?.dispose();
    await assistant?.close();
    try { await router?.close(); } finally { await writer.close(); }
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(repoParent);
    removeTempDir(otherRepoDir);
    removeTempDir(join(userOnlineDir, '..'));
    removeTempDir(join(userOfflineOrigDir, '..'));
    removeTempDir(join(userLockedDir, '..'));
  });

  // 初始化主仓库与另一个无关仓库，并在主仓库创建独立占位分支 creaone/wt/0。
  execFileSync('git', ['init', '-q', repoDir]);
  writeFileSync(join(repoDir, 'm.txt'), 'c1\n');
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, '-c', 'user.name=T', '-c', 'user.email=t@t.local', 'commit', '-qm', 'c1']);
  const commit1 = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', repoDir, 'branch', 'creaone/wt/0', commit1]);

  execFileSync('git', ['init', '-q', otherRepoDir]);
  writeFileSync(join(otherRepoDir, 'o.txt'), 'other\n');
  execFileSync('git', ['-C', otherRepoDir, 'add', '.']);
  execFileSync('git', ['-C', otherRepoDir, '-c', 'user.name=T', '-c', 'user.email=t@t.local', 'commit', '-qm', 'other']);

  // 创建同仓库的三棵独立用户工作树：在线、临时离线、锁定。
  execFileSync('git', ['-C', repoDir, 'worktree', 'add', '-q', '--detach', userOnlineDir, commit1]);
  execFileSync('git', ['-C', repoDir, 'worktree', 'add', '-q', '--detach', userOfflineOrigDir, commit1]);
  execFileSync('git', ['-C', repoDir, 'worktree', 'add', '-q', '--detach', userLockedDir, commit1]);
  execFileSync('git', ['-C', repoDir, 'worktree', 'lock', '--reason', '用户锁定', userLockedDir]);
  writeFileSync(join(userOfflineOrigDir, 'staged.txt'), 'keep me\n');
  execFileSync('git', ['-C', userOfflineOrigDir, 'add', 'staged.txt']);
  // 模拟磁盘未挂载：临时移走离线用户工作树。
  renameSync(userOfflineOrigDir, userOfflineMovedDir);

  const ws = store.createWorkspace({ name: 'M02Repo', kind: 'coding', rootPath: repoDir });
  const buildStack = () => {
    const fakeNativeLoop = { isActive: () => false, run: () => {}, close: async () => {} };
    const nativeAdapter = new NativeAdapter(fakeNativeLoop, store, {
      select: () => ({ id: 'm1', provider: { id: 'p1', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', models: ['m1'] } }),
    });
    const registry = new HarnessRegistry([nativeAdapter], () => ({}));
    const publish = (type, data) => { if (pc) pc.observeEvent(type, data, { authoritative: true }); };
    router = new SessionRouter({
      store, writer, native: nativeAdapter, registry,
      checkpoints: new GitCheckpoints(store, home),
      snapshots: new Snapshots(store, home),
      gate: new PermissionGate(store, () => {}),
      publish,
    });
    queues = new MessageQueues({
      store, agent: router, publish, hasPending: () => false, acceptsInstruction: () => false,
      isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
      checkAvailable: () => {}, startWorkflow: async () => {}, startDag: async () => {},
      editDagPrompt: () => {}, cancelQueuedDag: () => {},
      cancelQueuedExecutionRun: (runId, reason) => pc?.cancelQueuedExecutionRun(runId, reason),
    });
    assistant = new PersonalAssistantService({ store, signal: ac.signal });
    pc = new ProjectControlService({
      home, store, writer, agent: router, queues, registry, assistant, publish,
      isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
      signal: ac.signal,
    });
  };
  const restartStack = async () => {
    pc.dispose();
    await assistant.close();
    await router.close();
    await writer.close();
    store.close();
    ac = new AbortController();
    store = new Store(home);
    writer = new DatabaseWriter(home);
    buildStack();
  };
  buildStack();

  // M02 + M07：中断复验重启清理 -> 不注销在线/离线/锁定工作树，也不删除 creaone/wt/0。
  const sess1 = store.createSession({ workspaceId: ws.id, title: 'M02-s1', harnessId: 'creaone-native', permissionMode: 'standard' });
  const t1 = await pc.createTask({ workspaceId: ws.id, title: 'M02 复验中断', description: 'verify' });
  store.run("UPDATE project_tasks SET status='failed' WHERE id=?", t1.id);
  busySessionId = sess1.id;
  forceBusy = true;
  await pc.verifyTask(t1.id, {
    requestId: 'm02-r1', expectedRevision: pc.repository.task(t1.id).revision,
    targetSha: commit1, assigneeKind: 'agent', assigneeId: 'creaone-native', linkedSessionId: sess1.id, harnessId: 'creaone-native',
  });
  forceBusy = false;
  const run1 = pc.repository.taskDetail(t1.id).runs[0];
  const wt1 = run1.worktreePath;
  store.run("UPDATE execution_runs SET status='running', turn_id='m02-t1', worktree_ephemeral=1 WHERE id=?", run1.id);
  store.run("UPDATE session_queues SET items_json='[]', item_count=0, paused=NULL WHERE session_id=?", sess1.id);

  // M06 场景 A & B：构造目录已消失但原仓离线/改指他仓的复验记录。
  const sess2 = store.createSession({ workspaceId: ws.id, title: 'M06-s2', harnessId: 'creaone-native', permissionMode: 'standard' });
  const t2 = await pc.createTask({ workspaceId: ws.id, title: 'M06 离线核验', description: 'verify' });
  store.run("UPDATE project_tasks SET status='failed' WHERE id=?", t2.id);
  busySessionId = sess2.id;
  forceBusy = true;
  await pc.verifyTask(t2.id, {
    requestId: 'm06-r2', expectedRevision: pc.repository.task(t2.id).revision,
    targetSha: commit1, assigneeKind: 'agent', assigneeId: 'creaone-native', linkedSessionId: sess2.id, harnessId: 'creaone-native',
  });
  forceBusy = false;
  const run2 = pc.repository.taskDetail(t2.id).runs[0];
  const wt2 = run2.worktreePath;
  store.run("UPDATE execution_runs SET status='running', turn_id='m06-t2', worktree_ephemeral=1 WHERE id=?", run2.id);
  store.run("UPDATE session_queues SET items_json='[]', item_count=0, paused=NULL WHERE session_id=?", sess2.id);
  rmSync(wt2, { recursive: true, force: true });

  // M06：先移走原仓库 -> 重启后 run2 的 worktree_path 必须保留（不可提前清空）；同时 run1 因 preCommon 指向离线原仓也保留。
  renameSync(repoDir, repoOfflineDir);
  await restartStack();
  await pc.start();
  assert.equal(pc.repository.run(run2.id).status, 'interrupted');
  assert.equal(pc.repository.run(run2.id).worktreePath, wt2, '原仓库离线时严禁清空 worktree_path');
  assert.equal(pc.repository.run(run1.id).worktreePath, wt1, '原仓库离线时 run1 同样须保留路径');

  // M06 场景 B：工作区 rootPath 改指另一个不包含目标提交的仓库 -> 同样拒绝清空 run2 路径。
  store.run('UPDATE workspaces SET root_path=? WHERE id=?', otherRepoDir, ws.id);
  await restartStack();
  await pc.start();
  assert.equal(pc.repository.run(run2.id).worktreePath, wt2, '工作区改指他仓时严禁清空原仓登记路径');

  // 恢复原仓库与工作区路径 -> 再次重启：run1 与 run2 均定向清理完毕。
  store.run('UPDATE workspaces SET root_path=? WHERE id=?', repoDir, ws.id);
  renameSync(repoOfflineDir, repoDir);
  await restartStack();
  await pc.start();
  assert.equal(pc.repository.run(run1.id).worktreePath, null);
  assert.equal(pc.repository.run(run2.id).worktreePath, null);
  assert.equal(existsSync(wt1), false);

  // M02 核验：恢复挂载后，在线、离线（含暂存改动）、锁定三棵工作树全部完好无损。
  renameSync(userOfflineMovedDir, userOfflineOrigDir);
  assert.equal(hasRegisteredWorktree(repoDir, wt1), false);
  assert.equal(hasRegisteredWorktree(repoDir, wt2), false);
  assert.equal(hasRegisteredWorktree(repoDir, userOnlineDir), true);
  assert.equal(hasRegisteredWorktree(repoDir, userOfflineOrigDir), true, '离线用户工作树登记不得被全仓 prune 注销');
  assert.equal(hasRegisteredWorktree(repoDir, userLockedDir), true);
  const offlineStatus = execFileSync('git', ['-C', userOfflineOrigDir, 'status', '--short'], { encoding: 'utf8' });
  assert.match(offlineStatus, /A\s+staged\.txt/u, '离线工作树恢复挂载后 git status 与暂存状态必须保持可用');

  // M07 核验：预先存在的占位分支 creaone/wt/0 仍存在且指向原提交。
  const branchSha = execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', 'refs/heads/creaone/wt/0'], { encoding: 'utf8' }).trim();
  assert.equal(branchSha, commit1, '清理 detached 工作树不得删除或改动预先存在的 creaone/wt/0 分支');

  // M07 创建失败回滚亦不得删除 creaone/wt/0。
  await assert.rejects(
    () => pc.worktrees.createDetachedWorktree(repoDir, sess1.id, 'bad-task-rollback', 'deadbeef'.repeat(5)),
  );
  const branchShaAfterRollback = execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', 'refs/heads/creaone/wt/0'], { encoding: 'utf8' }).trim();
  assert.equal(branchShaAfterRollback, commit1, '创建 detached 工作树失败回滚亦不得删除 creaone/wt/0');
});

test('M03：删除已完成检查会话或工作区不退回当天额度，存量级联外键自动迁移，次日按时区正常归零', { timeout: 60_000 }, async t => {
  const { createKeychain } = await import('../electron/keychain.ts');
  const { DatabaseSync } = await import('node:sqlite');
  const { join } = await import('node:path');
  const { startRuntime } = await import('../src/runtime/server.ts');
  const { startFakeModel } = await import('./fixtures/fake-model.mjs');

  const home = makeTempDir();
  let modelHits = 0;
  const fake = await startFakeModel({
    respond: async ({ write }) => {
      modelHits += 1;
      write({ content: '```json\n{"status":"normal","summary":"M03 检查正常"}\n```' }, 'stop');
      return true;
    },
  });

  // 先验证存量带 ON DELETE CASCADE 的 assistant_usage_turns 自动无损迁移。
  {
    const legacyHome = makeTempDir();
    const s0 = new Store(legacyHome);
    const topic0 = new PersonalAssistantService({ store: s0 }).ensureHomeTopic();
    s0.run(
      `INSERT INTO assistant_usage_turns(session_id, turn_id, kind, usage_day, usage_timezone, usage_json, revision, updated_at)
       VALUES (?, 'm03-mig-turn', 'watch', '2026-12-29', 'UTC', '{"calls":1}', 1, '2026-12-29T10:00:00.000Z')`,
      topic0.sessionId,
    );
    s0.close();
    const raw = new DatabaseSync(join(legacyHome, 'creaone.sqlite'));
    raw.exec(`
      PRAGMA foreign_keys=OFF;
      DROP TABLE IF EXISTS assistant_usage_turns_old;
      CREATE TABLE assistant_usage_turns_old (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'chat' CHECK(kind IN ('chat','watch','proactive','memory_upkeep')),
        usage_day TEXT NOT NULL,
        usage_timezone TEXT NOT NULL DEFAULT 'UTC',
        usage_json TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(session_id, turn_id)
      );
      INSERT INTO assistant_usage_turns_old SELECT * FROM assistant_usage_turns;
      DROP TABLE assistant_usage_turns;
      ALTER TABLE assistant_usage_turns_old RENAME TO assistant_usage_turns;
      PRAGMA foreign_keys=ON;
    `);
    raw.close();
    const s1 = new Store(legacyHome);
    const ddl = s1.get("SELECT sql FROM sqlite_master WHERE type='table' AND name='assistant_usage_turns'").sql;
    assert.equal(/ON\s+DELETE\s+CASCADE/i.test(ddl), false, '存量 assistant_usage_turns 必须移除 ON DELETE CASCADE');
    s1.run('DELETE FROM sessions WHERE id=?', topic0.sessionId);
    assert.equal(s1.get("SELECT COUNT(*) AS n FROM assistant_usage_turns WHERE turn_id='m03-mig-turn'").n, 1, '迁移后删会话不得级联删除用量记录');
    s1.close();
    removeTempDir(legacyHome);
  }

  let rt;
  let db;
  t.after(async () => {
    try { db?.close(); } catch { /* 已关闭 */ }
    await rt?.close();
    await fake.close();
    removeTempDir(home);
  });

  const apiCall = async (method, path, body) => {
    const resp = await fetch(`${rt.config.baseUrl}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${rt.config.token}`,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await resp.text();
    const json = text ? JSON.parse(text) : null;
    assert.ok(resp.ok, `API ${method} ${path} 失败: ${resp.status} ${text}`);
    assert.equal(json.code, 0, `API ${method} ${path} 业务错误: ${JSON.stringify(json)}`);
    return json.data;
  };
  const waitFor = async (predicate, label, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail(`等待超时：${label}`);
  };

  rt = await startRuntime({ host: createKeychain(), home });
  await apiCall('POST', '/models', {
    name: 'M03Mock', apiType: 'openai-compatible', baseUrl: fake.baseUrl,
    apiKey: 'smoke-secret', models: ['primary'], isDefault: true,
  });
  await apiCall('PATCH', '/assistant/profile', {
    proactiveEnabled: true, proactiveDailyCap: 1,
    defaultHarnessId: 'creaone-native', defaultModelId: 'primary',
  });
  const wA = (await apiCall('POST', '/assistant/watches', {
    kind: 'periodic', title: 'M03-A', prompt: 'check A',
    rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', idempotencyKey: 'm03-a',
  })).watch;
  const wB = (await apiCall('POST', '/assistant/watches', {
    kind: 'periodic', title: 'M03-B', prompt: 'check B',
    rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', idempotencyKey: 'm03-b',
  })).watch;
  db = new DatabaseSync(join(home, 'creaone.sqlite'));
  db.prepare('UPDATE assistant_watches SET next_due_at=? WHERE id=?').run(new Date(Date.now() - 10_000).toISOString(), wA.id);
  db.close();
  await rt.close();
  rt = await startRuntime({ host: createKeychain(), home });
  db = new DatabaseSync(join(home, 'creaone.sqlite'));
  await waitFor(() => {
    const row = db.prepare('SELECT last_result_json FROM assistant_watches WHERE id=?').get(wA.id);
    return Boolean(row?.last_result_json && String(row.last_result_json).includes('M03 检查正常'));
  }, 'wA 完成');
  assert.equal(modelHits, 1);
  const checkSessionId = db.prepare('SELECT runtime_session_id FROM assistant_watch_occurrences WHERE watch_id=?').get(wA.id).runtime_session_id;
  assert.ok(checkSessionId);

  // 删除 A 的检查会话：正文被删除，但当天用量不回退。
  await apiCall('DELETE', `/sessions/${checkSessionId}`);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE id=?').get(checkSessionId).n, 0);
  const usageAfterDelete = await apiCall('GET', '/assistant/usage');
  assert.equal(usageAfterDelete.calls, 1);
  assert.equal(usageAfterDelete.proactiveRuns, 1);
  assert.equal(usageAfterDelete.proactiveCapExceeded, true);

  // 同一天让 B 到期并重启：必须继续被 budget_blocked，模型累计请求仍为 1。
  db.prepare('UPDATE assistant_watches SET next_due_at=? WHERE id=?').run(new Date(Date.now() - 5_000).toISOString(), wB.id);
  db.close();
  await rt.close();
  rt = await startRuntime({ host: createKeychain(), home });
  db = new DatabaseSync(join(home, 'creaone.sqlite'));
  await waitFor(() => {
    const row = db.prepare('SELECT last_result_json FROM assistant_watches WHERE id=?').get(wB.id);
    return Boolean(row?.last_result_json && String(row.last_result_json).includes('budget_blocked'));
  }, 'wB 被拦截');
  assert.equal(modelHits, 1, '删除 A 的检查会话后同一天 B 绝不得再次调用模型');
});

test('M04 & M05：启动前预检失败/建会话失败与豁免写失败均不吞错丢证据且释放预占，已启动失败保留预占', async t => {
  // M05：仅对写入 usage_state='waived' 注入一次 SQLite 失败 -> 保持 evaluated 且不清空 outcome_json；解除故障恢复后释放额度一次。
  {
    const home = makeTempDir();
    let store = new Store(home);
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    let svc;
    let modelStarts = 0;
    let failWaiveOnce = true;
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    const buildSvc = () => {
      const s = new PersonalAssistantService({
        store,
        now: () => new Date(nowMs),
        fullTurnRunner: async (watch) => {
          if (watch.title === 'M05-fail-prestart') {
            return {
              status: 'failed', matched: false, anomaly: false,
              error: '请先在设置中添加模型', summary: '启动前失败',
              usageTrackedByRuntime: true, noModelExecution: true,
            };
          }
          modelStarts += 1;
          return {
            status: 'normal', matched: false, anomaly: false, summary: 'M05-ok',
            evidence: { sessionId: s.ensureHomeTopic().sessionId, turnId: 'm05-real-turn' },
            usageTrackedByRuntime: true,
          };
        },
      });
      const origWaive = s.repository.markWatchOccurrenceUsageWaived.bind(s.repository);
      s.repository.markWatchOccurrenceUsageWaived = (key, d) => {
        if (failWaiveOnce) {
          failWaiveOnce = false;
          throw new Error('模拟豁免写入故障');
        }
        return origWaive(key, d);
      };
      return s;
    };
    svc = buildSvc();
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 1 });
    const w1 = svc.createWatch({
      kind: 'periodic', title: 'M05-fail-prestart', prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', idempotencyKey: 'm05-1',
    }).watch;
    const w2 = svc.createWatch({
      kind: 'periodic', title: 'M05-next', prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', idempotencyKey: 'm05-2',
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs - 1000).toISOString(), w1.id);
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs).toISOString(), w2.id);

    await assert.rejects(() => svc.tickWatches(), /模拟豁免写入故障/);
    const occMid = store.get('SELECT phase, usage_state, outcome_json FROM assistant_watch_occurrences WHERE watch_id=?', w1.id);
    assert.equal(occMid.phase, 'evaluated', '豁免写入失败时严禁结算清空 outcome_json');
    assert.equal(occMid.usage_state, 'pending');
    assert.ok(occMid.outcome_json && String(occMid.outcome_json).includes('noModelExecution'));

    // 解除故障并重启：第一项只补写豁免与结算（不重跑），第二项因 N04 暂缓未停用且在同轮自动补扫执行一次。
    await svc.close();
    store.close();
    store = new Store(home);
    svc = buildSvc();
    await svc.tickWatches();
    const occDone = store.get('SELECT phase, usage_state, outcome_json FROM assistant_watch_occurrences WHERE watch_id=?', w1.id);
    assert.equal(occDone.phase, 'settled');
    assert.equal(occDone.usage_state, 'waived');
    assert.equal(occDone.outcome_json, null);
    assert.equal(modelStarts, 1, '豁免恢复后第二项应自动补扫并正常执行');
    assert.equal(svc.repository.getDailyUsageSummary(new Date(nowMs)).proactiveRuns, 1, '最终当日已用额度应仅计第二项 1 次');
  }

  // M04：fullTurnRunner 抛出未捕获异常（如创建检查会话写库失败）不得被默认记为 1 次 watch 假账。
  {
    const home = makeTempDir();
    const store = new Store(home);
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    const svc = new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      fullTurnRunner: async () => {
        throw new Error('模拟建会话写库失败');
      },
    });
    t.after(async () => {
      await svc.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 1 });
    const w = svc.createWatch({
      kind: 'periodic', title: 'M04-throw', prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', idempotencyKey: 'm04-throw',
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs).toISOString(), w.id);
    await svc.tickWatches();
    assert.equal(store.get('SELECT COUNT(*) AS n FROM assistant_usage_turns').n, 0, 'full_turn 未捕获异常绝不得误记 calls:1 假账');
  }

  // M04：recordFailedWatchRunAtomic 传入 waiveUsage=true 在同一事务原子豁免并结算。
  {
    const home = makeTempDir();
    const store = new Store(home);
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    const svc = new PersonalAssistantService({ store, now: () => new Date(nowMs) });
    t.after(async () => {
      await svc.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    const topic = svc.ensureHomeTopic();
    const w = svc.createWatch({
      kind: 'periodic', title: 'M04-atomic-waive', prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', idempotencyKey: 'm04-aw',
    }).watch;
    const due = new Date(nowMs).toISOString();
    const occKey = `watch:${w.id}:${due}:gen0`;
    svc.repository.claimWatchOccurrence({ occurrenceKey: occKey, watchId: w.id, watchRevision: w.revision, scheduledFor: due }, new Date(nowMs));
    svc.repository.recordFailedWatchRunAtomic(w.id, {
      expectedRevision: w.revision, occurrenceKey: occKey, scheduledFor: due,
      error: '未找到可执行程序', nextDueAt: new Date(nowMs + 600_000).toISOString(), nowDate: new Date(nowMs), waiveUsage: true,
    });
    const row = store.get('SELECT phase, usage_state FROM assistant_watch_occurrences WHERE occurrence_key=?', occKey);
    assert.equal(row.phase, 'settled');
    assert.equal(row.usage_state, 'waived');
    assert.equal(svc.repository.getDailyUsageSummary(new Date(nowMs)).proactiveRuns, 0);
  }
});

test('N01：原项目已删除时两张等价旧卡改选同一项目必须阻断重复执行，保留原项目复用，可证不同项目独立', async t => {
  const { AssistantToolController } = await import('../src/runtime/assistant-tools.ts');
  const { computeProjectTaskAutoDigest } = await import('../src/storage/personal-assistant-repository.ts');

  const home = makeTempDir();
  let store = new Store(home);
  const wsA = store.createWorkspace({ name: 'N01RepoA', kind: 'coding', rootPath: makeTempDir() });
  const wsB = store.createWorkspace({ name: 'N01RepoB', kind: 'coding', rootPath: makeTempDir() });
  let svc = new PersonalAssistantService({ store });
  let tools = new AssistantToolController(() => svc);
  const topic = svc.ensureHomeTopic();

  const reopen = async () => {
    await svc.close();
    store.close();
    store = new Store(home);
    svc = new PersonalAssistantService({ store });
    tools = new AssistantToolController(() => svc);
  };
  t.after(async () => {
    await svc?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(wsA.rootPath);
    removeTempDir(wsB.rootPath);
  });

  // 场景 A：两版直接升级 + 正反序（删除原项目 A 后，两张等价旧卡先后改选 B 确认 -> 第二张必须抛 40901 阻断）
  for (const order of ['omit_first', 'empty_first']) {
    const turnId = `n01-del-${order}`;
    const title = `N01 已删原项目-${order}`;
    const deletedId = `ws-n01-deleted-${order}`;
    const digestOmit = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: deletedId, title, description: title,
      harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
    });
    const digestEmpty = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: deletedId, title, description: title,
      harnessId: null, providerId: null, modelId: '', modelSource: null, reasoning: null,
    });
    svc.updateProfile({ authorizedWorkspaceIds: [wsB.id], permissionCap: 'standard' });
    const cardOmit = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '目标项目未获授权，请先核对授权范围',
      payload: { description: title }, idempotencyKey: `proj:${turnId}:confirm:${digestOmit}`,
    }).draft;
    const cardEmpty = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '目标项目未获授权，请先核对授权范围',
      payload: { description: title }, idempotencyKey: `proj:${turnId}:confirm:${digestEmpty}`,
    }).draft;
    store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?', JSON.stringify({ description: title }), cardOmit.id);
    store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?', JSON.stringify({ description: title }), cardEmpty.id);

    const first = order === 'omit_first' ? cardOmit : cardEmpty;
    const second = order === 'omit_first' ? cardEmpty : cardOmit;
    const r1 = svc.confirmDraft(first.id, { expectedRevision: first.revision, workspaceId: wsB.id });
    assert.ok(r1.taskId);

    await reopen();
    assert.throws(
      () => svc.confirmDraft(second.id, { expectedRevision: second.revision, workspaceId: wsB.id }),
      err => err?.code === 40901,
      `${order} 删除原项目后第二张等价旧卡必须阻断重复执行`,
    );
    assert.equal(store.get('SELECT COUNT(*) AS n FROM project_tasks WHERE title=?', title).n, 1);
    assert.equal(store.get('SELECT COUNT(*) AS n FROM execution_runs WHERE task_id=?', r1.taskId).n, 1);
  }

  // 对照 B：保留原项目 A -> 两张等价旧卡改选 B 确认可直接复用同一任务。
  {
    const turnId = 'n01-kept-a';
    const title = 'N01 保留A复用';
    const digestOmit = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: title,
      harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
    });
    const digestEmpty = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: title,
      harnessId: null, providerId: null, modelId: '', modelSource: null, reasoning: null,
    });
    svc.updateProfile({ authorizedWorkspaceIds: [wsB.id], permissionCap: 'standard' });
    const c1 = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '目标项目未获授权，请先核对授权范围',
      payload: { description: title }, idempotencyKey: `proj:${turnId}:confirm:${digestOmit}`,
    }).draft;
    const c2 = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '目标项目未获授权，请先核对授权范围',
      payload: { description: title }, idempotencyKey: `proj:${turnId}:confirm:${digestEmpty}`,
    }).draft;
    store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?', JSON.stringify({ description: title }), c1.id);
    store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?', JSON.stringify({ description: title }), c2.id);

    const r1 = svc.confirmDraft(c1.id, { expectedRevision: c1.revision, workspaceId: wsB.id });
    const r2 = svc.confirmDraft(c2.id, { expectedRevision: c2.revision, workspaceId: wsB.id });
    assert.equal(r2.duplicate, true);
    assert.equal(r2.taskId, r1.taskId);
    assert.equal(store.get('SELECT COUNT(*) AS n FROM project_tasks WHERE title=?', title).n, 1);
  }

  // 对照 C：可证明原项目不同（卡 1 真正未指定 null，卡 2 原指定已删除项目）-> 保持独立创建两个任务。
  {
    const turnId = 'n01-distinct-origin';
    const title = 'N01 未指定与已删独立';
    const digestNull = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: null, title, description: title,
      harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
    });
    const digestDel = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: 'ws-n01-other-deleted', title, description: title,
      harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
    });
    svc.updateProfile({ authorizedWorkspaceIds: [wsB.id], permissionCap: 'standard' });
    const cNull = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '请选择要执行的目标已授权项目',
      payload: { description: title }, idempotencyKey: `proj:${turnId}:confirm:${digestNull}`,
    }).draft;
    const cDel = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '目标项目未获授权，请先核对授权范围',
      payload: { description: title }, idempotencyKey: `proj:${turnId}:confirm:${digestDel}`,
    }).draft;
    store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?', JSON.stringify({ description: title }), cNull.id);
    store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?', JSON.stringify({ description: title }), cDel.id);

    const r1 = svc.confirmDraft(cNull.id, { expectedRevision: cNull.revision, workspaceId: wsB.id });
    const r2 = svc.confirmDraft(cDel.id, { expectedRevision: cDel.revision, workspaceId: wsB.id });
    assert.notEqual(r1.taskId, r2.taskId);
    assert.equal(store.get('SELECT COUNT(*) AS n FROM project_tasks WHERE title=?', title).n, 2);
  }
  void tools;
});

test('N02：内置引擎跨午夜首帧用量快照与后续修订严格归属领取日，bindWatchOccurrenceRuntimeTurn 校正早到快照', async t => {
  const home = makeTempDir();
  let store = new Store(home);
  let currentMs = Date.parse('2026-12-28T23:59:59.000Z');
  let svc;
  const turnId = 'n02-early-frame-turn';
  t.after(async () => {
    await svc?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
  });
  const buildSvc = () => new PersonalAssistantService({ store, now: () => new Date(currentMs) });
  svc = buildSvc();
  const topic = svc.ensureHomeTopic();
  svc.updateProfile({ timezone: 'UTC', proactiveEnabled: true, proactiveDailyCap: 1 });
  const wA = svc.createWatch({
    kind: 'periodic', title: 'N02-A', prompt: 'p', originTopicId: topic.sessionId,
    rule: { scheduleType: 'interval', everyMinutes: 60 }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', idempotencyKey: 'n02-a',
  }).watch;
  const dueA = new Date(currentMs).toISOString();
  const occKey = `watch:${wA.id}:${dueA}:gen0`;
  svc.repository.claimWatchOccurrence({ occurrenceKey: occKey, watchId: wA.id, watchRevision: wA.revision, scheduledFor: dueA }, new Date(currentMs));

  // 模拟跨午夜后，revision=1/calls=0 的首帧快照抢先在 bind 之前入库到 2026-12-29。
  currentMs = Date.parse('2026-12-29T00:00:01.000Z');
  svc.repository.recordUsageTurn({
    sessionId: topic.sessionId,
    turnId,
    kind: 'watch',
    usage: { calls: 0, inputTokens: 0, outputTokens: 0, durationMs: 0 },
    revision: 1,
  }, new Date(currentMs));
  assert.equal(store.get('SELECT usage_day FROM assistant_usage_turns WHERE turn_id=?', turnId).usage_day, '2026-12-29');

  // 执行绑定 -> 必须原子校正早到首帧的 usage_day 到冻结领取日 2026-12-28，并将 usage_state 置为 recorded。
  svc.repository.bindWatchOccurrenceRuntimeTurn(occKey, topic.sessionId, turnId, new Date(currentMs));
  const afterBind = store.get('SELECT usage_day, usage_timezone FROM assistant_usage_turns WHERE turn_id=?', turnId);
  assert.equal(afterBind.usage_day, '2026-12-28');
  assert.equal(afterBind.usage_timezone, 'UTC');
  assert.equal(store.get('SELECT usage_state FROM assistant_watch_occurrences WHERE occurrence_key=?', occKey).usage_state, 'recorded');

  // 后续 revision=2 到达时仍保持 2026-12-28，29 日用量为 0 且次日允许继续执行。
  svc.observeTaskUsage({
    sessionId: topic.sessionId, turnId, calls: 1, inputTokens: 80, outputTokens: 20, elapsedMs: 60, costUsd: 0.01, revision: 2,
  });
  assert.equal(store.get('SELECT usage_day FROM assistant_usage_turns WHERE turn_id=?', turnId).usage_day, '2026-12-28');
  assert.equal(svc.repository.getDailyUsageSummary(new Date('2026-12-28T12:00:00.000Z')).proactiveRuns, 1);
  assert.equal(svc.repository.getDailyUsageSummary(new Date('2026-12-29T12:00:00.000Z')).proactiveRuns, 0);
  assert.equal(svc.canRunProactive('watch', new Date('2026-12-29T12:00:00.000Z')).allowed, true);
});

test('N03 & N06：目录消失时分支改指/克隆同名分支绝不误删；克隆含相同提交及原路径替换均保留 worktree_path', async t => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync, renameSync, rmSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { GitWorktrees } = await import('../src/storage/git-worktrees.ts');
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');
  const { HarnessRegistry } = await import('../src/runtime/harnesses/registry.ts');
  const { NativeAdapter } = await import('../src/runtime/harnesses/native-adapter.ts');
  const { GitCheckpoints } = await import('../src/storage/git-checkpoints.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const { PermissionGate } = await import('../src/runtime/permission-gate.ts');
  const { DatabaseWriter } = await import('../src/storage/database-writer.ts');

  const home = makeTempDir();
  const repoParent = makeTempDir();
  const repoDir = join(repoParent, 'orig');
  const origMovedDir = join(repoParent, 'orig-moved');
  const cloneDir = join(repoParent, 'clone');
  let ac = new AbortController();
  let store = new Store(home);
  let writer = new DatabaseWriter(home);
  let pc;
  let router;
  let queues;
  let assistant;

  t.after(async () => {
    try {
      if (existsSync(origMovedDir)) {
        if (existsSync(repoDir)) renameSync(repoDir, cloneDir);
        renameSync(origMovedDir, repoDir);
      }
    } catch { /* 恢复现场 */ }
    ac.abort();
    pc?.dispose();
    await assistant?.close();
    try { await router?.close(); } finally { await writer.close(); }
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(repoParent);
  });

  execFileSync('git', ['init', '-q', repoDir]);
  writeFileSync(join(repoDir, 'a.txt'), 'v1\n');
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, '-c', 'user.name=T', '-c', 'user.email=t@t.local', 'commit', '-qm', 'v1']);
  const commit1 = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['clone', '-q', repoDir, cloneDir]);

  const { detectGitRepo } = await import('../src/storage/git-checkpoints.ts');
  const { canonicalDirectory } = await import('../src/platform/paths.ts');
  const repoDirCanonical = canonicalDirectory(repoDir);
  const cloneDirCanonical = canonicalDirectory(cloneDir);
  // N03 场景 A & B：创建带分支工作树 -> 目录消失后把分支改指新提交 / 克隆建同名分支 -> 清理绝不误删分支。
  const trees = new GitWorktrees(canonicalDirectory(home));
  const wt = await trees.createWorktree(detectGitRepo(repoDirCanonical), 'sess-n03', 'task-n03-1');
  execFileSync('git', ['-C', repoDir, 'worktree', 'remove', '--force', wt.worktreePath]);
  writeFileSync(join(repoDir, 'new.txt'), 'user-work\n');
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, '-c', 'user.name=T', '-c', 'user.email=t@t.local', 'commit', '-qm', 'user-commit']);
  const userCommit = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', repoDir, 'branch', '-f', wt.worktreeBranch, userCommit]);
  execFileSync('git', ['-C', cloneDir, 'branch', wt.worktreeBranch, commit1]);

  await trees.removeWorktree(detectGitRepo(repoDirCanonical), wt.worktreePath, wt.worktreeBranch, { expectedRepoId: wt.worktreeRepoId });
  assert.equal(
    execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', `refs/heads/${wt.worktreeBranch}`], { encoding: 'utf8' }).trim(),
    userCommit,
    '同仓分支已改指新提交时严禁删除',
  );
  await trees.removeWorktree(detectGitRepo(cloneDirCanonical), wt.worktreePath, wt.worktreeBranch, { expectedRepoId: wt.worktreeRepoId });
  assert.equal(
    execFileSync('git', ['-C', cloneDir, 'rev-parse', '--verify', `refs/heads/${wt.worktreeBranch}`], { encoding: 'utf8' }).trim(),
    commit1,
    '另一份克隆中的同名分支严禁删除',
  );

  // N03 场景 C：正常创建并正常清理 -> 分支与私有 refs 均干净删除，重复清理幂等。
  const wtNormal = await trees.createWorktree(detectGitRepo(repoDirCanonical), 'sess-n03', 'ok-n03-2');
  await trees.removeWorktree(detectGitRepo(repoDirCanonical), wtNormal.worktreePath, wtNormal.worktreeBranch, { expectedRepoId: wtNormal.worktreeRepoId });
  assert.equal(execFileSync('git', ['-C', repoDir, 'branch', '--list', wtNormal.worktreeBranch], { encoding: 'utf8' }).trim(), '');
  assert.equal(execFileSync('git', ['-C', repoDir, 'for-each-ref', 'refs/creaone/worktrees'], { encoding: 'utf8' }).trim(), '');
  assert.equal(execFileSync('git', ['-C', repoDir, 'for-each-ref', 'refs/creaone/worktree-bases/sess-n03/ok-n03-2'], { encoding: 'utf8' }).trim(), '');
  await trees.removeWorktree(detectGitRepo(repoDirCanonical), wtNormal.worktreePath, wtNormal.worktreeBranch, { expectedRepoId: wtNormal.worktreeRepoId });

  // N06：工作区改指含相同提交的克隆 + 把克隆放到原仓库原路径 -> 均须保留 worktree_path，切回原仓才清理。
  const ws = store.createWorkspace({ name: 'N06Repo', kind: 'coding', rootPath: repoDir });
  let forceBusy = false;
  let busySessionId = '';
  const buildStack = () => {
    const fakeNativeLoop = { isActive: () => false, run: () => {}, close: async () => {} };
    const nativeAdapter = new NativeAdapter(fakeNativeLoop, store, {
      select: () => ({ id: 'm1', provider: { id: 'p1', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', models: ['m1'] } }),
    });
    const registry = new HarnessRegistry([nativeAdapter], () => ({}));
    const publish = (type, data) => { if (pc) pc.observeEvent(type, data, { authoritative: true }); };
    router = new SessionRouter({
      store, writer, native: nativeAdapter, registry,
      checkpoints: new GitCheckpoints(store, home),
      snapshots: new Snapshots(store, home),
      gate: new PermissionGate(store, () => {}),
      publish,
    });
    queues = new MessageQueues({
      store, agent: router, publish, hasPending: () => false, acceptsInstruction: () => false,
      isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
      checkAvailable: () => {}, startWorkflow: async () => {}, startDag: async () => {},
      editDagPrompt: () => {}, cancelQueuedDag: () => {},
      cancelQueuedExecutionRun: (runId, reason) => pc?.cancelQueuedExecutionRun(runId, reason),
    });
    assistant = new PersonalAssistantService({ store, signal: ac.signal });
    pc = new ProjectControlService({
      home, store, writer, agent: router, queues, registry, assistant, publish,
      isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
      signal: ac.signal,
    });
  };
  const restartStack = async () => {
    pc.dispose();
    await assistant.close();
    await router.close();
    await writer.close();
    store.close();
    ac = new AbortController();
    store = new Store(home);
    writer = new DatabaseWriter(home);
    buildStack();
  };
  buildStack();

  const sess = store.createSession({ workspaceId: ws.id, title: 'N06-s', harnessId: 'creaone-native', permissionMode: 'standard' });
  const task = await pc.createTask({ workspaceId: ws.id, title: 'N06 克隆保护', description: 'verify' });
  store.run("UPDATE project_tasks SET status='failed' WHERE id=?", task.id);
  busySessionId = sess.id;
  forceBusy = true;
  await pc.verifyTask(task.id, {
    requestId: 'n06-r1', expectedRevision: pc.repository.task(task.id).revision,
    targetSha: commit1, assigneeKind: 'agent', assigneeId: 'creaone-native', linkedSessionId: sess.id, harnessId: 'creaone-native',
  });
  forceBusy = false;
  const run = pc.repository.taskDetail(task.id).runs[0];
  assert.ok(run.worktreeRepoId, '建树时必须持久化原仓库身份 worktree_repo_id');
  const wtPath = run.worktreePath;
  store.run("UPDATE execution_runs SET status='running', turn_id='n06-t1', worktree_ephemeral=1 WHERE id=?", run.id);
  store.run("UPDATE session_queues SET items_json='[]', item_count=0, paused=NULL WHERE session_id=?", sess.id);
  rmSync(wtPath, { recursive: true, force: true });

  // 场景 A：改指包含相同提交 commit1 的克隆。
  store.run('UPDATE workspaces SET root_path=? WHERE id=?', cloneDir, ws.id);
  await restartStack();
  await pc.start();
  assert.equal(pc.repository.run(run.id).worktreePath, wtPath, '改指含相同提交的克隆时严禁清空原仓登记路径');

  // 场景 B：把克隆放到原仓库原路径。
  store.run('UPDATE workspaces SET root_path=? WHERE id=?', repoDir, ws.id);
  renameSync(repoDir, origMovedDir);
  renameSync(cloneDir, repoDir);
  await restartStack();
  await pc.start();
  assert.equal(pc.repository.run(run.id).worktreePath, wtPath, '原路径被相同历史克隆替换时严禁清空路径');

  // 切回原仓库 -> 成功定向清理并清空路径。
  renameSync(repoDir, cloneDir);
  renameSync(origMovedDir, repoDir);
  await restartStack();
  await pc.start();
  assert.equal(pc.repository.run(run.id).worktreePath, null);
  assert.equal(hasRegisteredWorktree(repoDir, wtPath), false);
});

test('N04：豁免写入短暂失败时暂缓同批次一次性检查（不写 budget_blocked 停用），恢复后自动执行恰好一次', async t => {
  const home = makeTempDir();
  let store = new Store(home);
  const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
  let svc;
  let onceStarts = 0;
  let failWaiveOnce = true;
  t.after(async () => {
    await svc?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
  });
  const buildSvc = () => {
    const s = new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      fullTurnRunner: async (watch) => {
        if (watch.title === 'N04-A-prestart') {
          return {
            status: 'failed', matched: false, anomaly: false,
            error: '未找到可执行程序', summary: '启动前失败',
            usageTrackedByRuntime: true, noModelExecution: true, prestartFailed: true,
          };
        }
        onceStarts += 1;
        return {
          status: 'normal', matched: false, anomaly: false, summary: 'N04-once-ok',
          evidence: { sessionId: s.ensureHomeTopic().sessionId, turnId: 'n04-once-turn' },
          usageTrackedByRuntime: true,
        };
      },
    });
    const origWaive = s.repository.markWatchOccurrenceUsageWaived.bind(s.repository);
    s.repository.markWatchOccurrenceUsageWaived = (key, d, clearTurn) => {
      if (failWaiveOnce) {
        failWaiveOnce = false;
        throw new Error('模拟豁免写入故障');
      }
      return origWaive(key, d, clearTurn);
    };
    return s;
  };
  svc = buildSvc();
  const topic = svc.ensureHomeTopic();
  svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 1 });
  const wA = svc.createWatch({
    kind: 'periodic', title: 'N04-A-prestart', prompt: 'p', originTopicId: topic.sessionId,
    rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', idempotencyKey: 'n04-a',
  }).watch;
  const onceDue = new Date(nowMs).toISOString();
  const wB = svc.createWatch({
    kind: 'periodic', title: 'N04-B-once', prompt: 'p', originTopicId: topic.sessionId,
    rule: { scheduleType: 'once', runAt: onceDue }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', enabled: false, idempotencyKey: 'n04-b',
  }).watch;
  store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs - 1000).toISOString(), wA.id);
  store.run('UPDATE assistant_watches SET enabled=1, next_due_at=? WHERE id=?', onceDue, wB.id);

  // 首次 tick：A 豁免写入失败 -> B（once）绝不能被写入 budget_blocked 或停用！
  await assert.rejects(() => svc.tickWatches(), /模拟豁免写入故障/);
  const bMid = svc.repository.getWatch(wB.id);
  assert.equal(bMid.enabled, true, '预算待核实时一次性检查 B 必须保持启用');
  assert.equal(bMid.nextDueAt, onceDue, '预算待核实时一次性检查 B 不得推进或清空到期时间');
  assert.equal(onceStarts, 0);

  // 解除故障并重启（绝不手改 B 的 next_due_at）：A 恢复豁免且 B 在本轮同批自动执行恰好一次。
  await svc.close();
  store.close();
  store = new Store(home);
  svc = buildSvc();
  await svc.tickWatches();
  assert.equal(store.get('SELECT usage_state FROM assistant_watch_occurrences WHERE watch_id=?', wA.id).usage_state, 'waived');
  assert.equal(onceStarts, 1, '恢复后未修改到期时间的一次性检查 B 必须自动执行恰好一次');
  assert.equal(svc.repository.getWatch(wB.id).enabled, false);
});

test('N05：形似自动键的显式自定义幂等键（短后缀及 24 位十六进制）创建、重放与确认均正常复用，冲突仍报 40901', async t => {
  const { AssistantToolController } = await import('../src/runtime/assistant-tools.ts');

  const home = makeTempDir();
  let store = new Store(home);
  const wsA = store.createWorkspace({ name: 'N05RepoA', kind: 'coding', rootPath: makeTempDir() });
  let svc = new PersonalAssistantService({ store });
  let tools = new AssistantToolController(() => svc);
  const topic = svc.ensureHomeTopic();

  const reopen = async () => {
    await svc.close();
    store.close();
    store = new Store(home);
    svc = new PersonalAssistantService({ store });
    tools = new AssistantToolController(() => svc);
  };
  t.after(async () => {
    await svc?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(wsA.rootPath);
  });

  const keys = ['proj:build:req:102', 'proj:build:req:0123456789abcdef01234567'];
  for (const key of keys) {
    // 1) 未授权生成待确认卡 -> 授权后原样重放（含重启）与确认均成功复用不报 40901。
    svc.updateProfile({ authorizedWorkspaceIds: [], permissionCap: 'standard' });
    const title = `N05 待确认-${key}`;
    const c1 = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId: 'n05-t1' },
      { workspaceId: wsA.id, title, idempotencyKey: key },
    );
    assert.equal(c1.status, 'awaiting_confirmation');
    svc.updateProfile({ authorizedWorkspaceIds: [wsA.id], permissionCap: 'standard' });
    await reopen();
    const c2 = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId: 'n05-t1' },
      { workspaceId: wsA.id, title, idempotencyKey: key },
    );
    assert.equal(c2.duplicate, true);
    assert.equal(c2.draft.id, c1.draft.id);
    const confirmed = svc.confirmDraft(c1.draft.id, { expectedRevision: c1.draft.revision, workspaceId: wsA.id });
    assert.ok(confirmed.taskId);
    const c3 = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId: 'n05-t1' },
      { workspaceId: wsA.id, title, idempotencyKey: key },
    );
    assert.equal(c3.duplicate, true);
    assert.equal(c3.taskId, confirmed.taskId);

    // 2) 反例：相同显式键换不同标题必须抛 40901。
    assert.throws(
      () => tools.requestProjectTask(
        { sessionId: topic.sessionId, turnId: 'n05-t1' },
        { workspaceId: wsA.id, title: `${title}-冲突`, idempotencyKey: key },
      ),
      err => err?.code === 40901,
    );

    // 3) 已授权直接执行同样支持形似自动键的显式键重放。
    const directKey = `${key}:direct`.replace(':direct', '');
    const dKey = directKey === 'proj:build:req:102' ? 'proj:build:req:101' : 'proj:build:req:fedcba9876543210fedcba98';
    const dTitle = `N05 直发-${dKey}`;
    const d1 = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId: 'n05-t2' },
      { workspaceId: wsA.id, title: dTitle, idempotencyKey: dKey },
    );
    assert.equal(d1.status, 'started');
    await reopen();
    const d2 = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId: 'n05-t2' },
      { workspaceId: wsA.id, title: dTitle, idempotencyKey: dKey },
    );
    assert.equal(d2.duplicate, true);
    assert.equal(d2.taskId, d1.taskId);
  }
});

test('O01：两次确认之间删除原项目 A，等价旧卡复用唯一任务；反例（首确前删 A/未指定/不同项目/不同正文）仍严格区分', async t => {
  const { computeProjectTaskAutoDigest } = await import('../src/storage/personal-assistant-repository.ts');

  const home = makeTempDir();
  let store = new Store(home);
  let svc = new PersonalAssistantService({ store });
  const topic = svc.ensureHomeTopic();
  const wsB = store.createWorkspace({ name: 'O01RepoB', kind: 'coding', rootPath: makeTempDir() });
  const wsC = store.createWorkspace({ name: 'O01RepoC', kind: 'coding', rootPath: makeTempDir() });

  const reopen = async () => {
    await svc.close();
    store.close();
    store = new Store(home);
    svc = new PersonalAssistantService({ store });
  };
  t.after(async () => {
    await svc?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(wsB.rootPath);
    removeTempDir(wsC.rootPath);
  });

  // 1) 正反序：第一张在 A 存在时确认并改选 B -> 删除 A 并重启 -> 第二张缺少 _originWorkspaceId 改选 B 仍必须复用第一张任务。
  for (const order of ['omit_first', 'empty_first']) {
    const wsA = store.createWorkspace({ name: `O01RepoA-${order}`, kind: 'coding', rootPath: makeTempDir() });
    const turnId = `o01-between-${order}`;
    const title = `O01 两次确认间删A-${order}`;
    const digestOmit = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: title,
      harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
    });
    const digestEmpty = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: title,
      harnessId: null, providerId: null, modelId: '', modelSource: null, reasoning: null,
    });
    svc.updateProfile({ authorizedWorkspaceIds: [wsB.id], permissionCap: 'standard' });
    const cardOmit = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '目标项目未获授权，请先核对授权范围',
      payload: { description: title }, idempotencyKey: `proj:${turnId}:confirm:${digestOmit}`,
    }).draft;
    const cardEmpty = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '目标项目未获授权，请先核对授权范围',
      payload: { description: title, modelId: '' }, idempotencyKey: `proj:${turnId}:confirm:${digestEmpty}`,
    }).draft;
    const [first, second] = order === 'omit_first' ? [cardOmit, cardEmpty] : [cardEmpty, cardOmit];

    const r1 = svc.confirmDraft(first.id, { expectedRevision: first.revision, workspaceId: wsB.id });
    assert.ok(r1.taskId);
    // 删除原项目 A 并重启。
    store.run('DELETE FROM workspaces WHERE id=?', wsA.id);
    removeTempDir(wsA.rootPath);
    await reopen();

    const r2 = svc.confirmDraft(second.id, { expectedRevision: second.revision, workspaceId: wsB.id });
    assert.equal(r2.duplicate, true, `${order}：第二张旧卡必须密码学反证并复用第一张任务`);
    assert.equal(r2.taskId, r1.taskId);
    assert.equal(
      store.get('SELECT count(*) AS cnt FROM project_tasks WHERE title=?', title).cnt,
      1,
    );
  }

  // 2) 反例：第一张确认前 A 已被删除 -> 双方均 unknown，第二张必须报 40901 阻断重复启动。
  {
    const turnId = 'o01-before-delete';
    const title = 'O01 首确前删A';
    const goneId = 'ws-o01-gone-before';
    const d1 = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: goneId, title, description: title,
      harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
    });
    const d2 = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: goneId, title, description: title,
      harnessId: null, providerId: null, modelId: '', modelSource: null, reasoning: null,
    });
    svc.updateProfile({ authorizedWorkspaceIds: [wsB.id], permissionCap: 'standard' });
    const c1 = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '目标项目未获授权，请先核对授权范围',
      payload: { description: title }, idempotencyKey: `proj:${turnId}:confirm:${d1}`,
    }).draft;
    const c2 = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '目标项目未获授权，请先核对授权范围',
      payload: { description: title, modelId: '' }, idempotencyKey: `proj:${turnId}:confirm:${d2}`,
    }).draft;
    svc.confirmDraft(c1.id, { expectedRevision: c1.revision, workspaceId: wsB.id });
    assert.throws(
      () => svc.confirmDraft(c2.id, { expectedRevision: c2.revision, workspaceId: wsB.id }),
      err => err?.code === 40901,
      '双方均 unknown 时必须继续阻断自动重复执行',
    );
  }

  // 3) 反例：指定不同原项目（A vs C）、或未指定项目（null）、或不同正文 -> 各自独立创建任务不误合并。
  {
    const wsA2 = store.createWorkspace({ name: 'O01RepoA2', kind: 'coding', rootPath: makeTempDir() });
    t.after(() => removeTempDir(wsA2.rootPath));
    const turnId = 'o01-distinct';
    const title = 'O01 不同目标独立';
    svc.updateProfile({ authorizedWorkspaceIds: [wsB.id], permissionCap: 'standard' });
    const dA = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsA2.id, title, description: title,
      harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
    });
    const dC = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsC.id, title, description: title,
      harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
    });
    const dNull = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: null, title, description: title,
      harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
    });
    const cA = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '目标项目未获授权，请先核对授权范围',
      payload: { description: title }, idempotencyKey: `proj:${turnId}:confirm:${dA}`,
    }).draft;
    const cC = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '目标项目未获授权，请先核对授权范围',
      payload: { description: title }, idempotencyKey: `proj:${turnId}:confirm:${dC}`,
    }).draft;
    const cNull = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '请明确目标项目',
      payload: { description: title }, idempotencyKey: `proj:${turnId}:confirm:${dNull}`,
    }).draft;
    const rA = svc.confirmDraft(cA.id, { expectedRevision: cA.revision, workspaceId: wsB.id });
    store.run('DELETE FROM workspaces WHERE id=?', wsA2.id);
    const rC = svc.confirmDraft(cC.id, { expectedRevision: cC.revision, workspaceId: wsB.id });
    const rNull = svc.confirmDraft(cNull.id, { expectedRevision: cNull.revision, workspaceId: wsB.id });
    assert.equal(new Set([rA.taskId, rC.taskId, rNull.taskId]).size, 3, '不同原项目或未指定项目绝不可误合并');
  }
});

test('O02 & O07 & O08：克隆复用同路径保目录保文件、无标记旧记录改指克隆保路径、分支引用锁冲突保留 baseRef 可重试', async t => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');
  const { HarnessRegistry } = await import('../src/runtime/harnesses/registry.ts');
  const { NativeAdapter } = await import('../src/runtime/harnesses/native-adapter.ts');
  const { GitCheckpoints, detectGitRepo } = await import('../src/storage/git-checkpoints.ts');
  const { canonicalDirectory } = await import('../src/platform/paths.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const { PermissionGate } = await import('../src/runtime/permission-gate.ts');
  const { DatabaseWriter } = await import('../src/storage/database-writer.ts');
  const { ensureRepoIdentity, GitWorktrees } = await import('../src/storage/git-worktrees.ts');

  const home = canonicalDirectory(makeTempDir());
  const parent = canonicalDirectory(makeTempDir());
  const repoDir = join(parent, 'repo-a');
  const cloneMarkedDir = join(parent, 'clone-marked');
  const cloneUnmarkedDir = join(parent, 'clone-unmarked');
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', repoDir]);
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
  writeFileSync(join(repoDir, 'a.txt'), 'v1\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init']);
  const commit1 = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['clone', repoDir, cloneMarkedDir]);
  execFileSync('git', ['clone', repoDir, cloneUnmarkedDir]);
  ensureRepoIdentity(join(cloneMarkedDir, '.git'));

  let store = new Store(home);
  let writer = new DatabaseWriter(home);
  const ws = store.createWorkspace({ name: 'O02RepoA', kind: 'coding', rootPath: repoDir });
  let ac = new AbortController();
  let pc; let router; let queues; let assistant;
  let forceBusy = false; let busySessionId = '';
  const buildStack = () => {
    const fakeNativeLoop = { isActive: () => false, run: () => {}, close: async () => {} };
    const nativeAdapter = new NativeAdapter(fakeNativeLoop, store, {
      select: () => ({ id: 'm1', provider: { id: 'p1', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', models: ['m1'] } }),
    });
    const registry = new HarnessRegistry([nativeAdapter], () => ({}));
    const publishStack = (type, data) => { if (pc) pc.observeEvent(type, data, { authoritative: true }); };
    router = new SessionRouter({
      store, writer, native: nativeAdapter, registry,
      checkpoints: new GitCheckpoints(store, home),
      snapshots: new Snapshots(store, home),
      gate: new PermissionGate(store, () => {}),
      publish: publishStack,
    });
    queues = new MessageQueues({
      store, agent: router, publish: publishStack, hasPending: () => false, acceptsInstruction: () => false,
      isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
      checkAvailable: () => {}, startWorkflow: async () => {}, startDag: async () => {},
      editDagPrompt: () => {}, cancelQueuedDag: () => {},
      cancelQueuedExecutionRun: (runId, reason) => pc?.cancelQueuedExecutionRun(runId, reason),
    });
    assistant = new PersonalAssistantService({ store, signal: ac.signal });
    pc = new ProjectControlService({
      home, store, writer, agent: router, queues, registry, assistant, publish: publishStack,
      isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
      signal: ac.signal,
    });
  };
  const restartStack = async () => {
    pc.dispose();
    await assistant.close();
    await router.close();
    await writer.close();
    store.close();
    ac = new AbortController();
    store = new Store(home);
    writer = new DatabaseWriter(home);
    buildStack();
  };
  t.after(async () => {
    pc?.dispose();
    await assistant?.close();
    await router?.close();
    await writer?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(parent);
  });
  buildStack();

  // O02：创建复验任务并模拟中断 -> 原路径分别被「有不同身份克隆 B」「无身份克隆 C」「普通目录」复用。
  const sess = store.createSession({ workspaceId: ws.id, title: 'O02-s', harnessId: 'creaone-native', permissionMode: 'standard' });
  const task = await pc.createTask({ workspaceId: ws.id, title: 'O02 原路径保护', description: 'verify' });
  store.run("UPDATE project_tasks SET status='failed' WHERE id=?", task.id);
  busySessionId = sess.id;
  forceBusy = true;
  await pc.verifyTask(task.id, {
    requestId: 'o02-r1', expectedRevision: pc.repository.task(task.id).revision,
    targetSha: commit1, assigneeKind: 'agent', assigneeId: 'creaone-native', linkedSessionId: sess.id, harnessId: 'creaone-native',
  });
  forceBusy = false;
  const runO02 = pc.repository.taskDetail(task.id).runs[0];
  const wtPathO02 = runO02.worktreePath;
  assert.ok(runO02.worktreeRepoId);
  store.run("UPDATE execution_runs SET status='running', turn_id='o02-t1', worktree_ephemeral=1 WHERE id=?", runO02.id);
  store.run("UPDATE session_queues SET items_json='[]', item_count=0, paused=NULL WHERE session_id=?", sess.id);

  // 移除 A 的工作树目录但保留 A 的 Git 登记。
  rmSync(wtPathO02, { recursive: true, force: true });

  // O02a：有不同身份标记的克隆 B 复用原路径 + 写入未提交 local-note.txt。
  execFileSync('git', ['-C', cloneMarkedDir, 'worktree', 'add', '--detach', wtPathO02, commit1]);
  writeFileSync(join(wtPathO02, 'local-note.txt'), 'keep-clone-marked\n', 'utf8');
  await restartStack();
  await pc.start();
  assert.equal(existsSync(join(wtPathO02, 'local-note.txt')), true, '有不同身份的克隆 B 目录与文件严禁被删除');
  assert.equal(readFileSync(join(wtPathO02, 'local-note.txt'), 'utf8'), 'keep-clone-marked\n');
  assert.equal(hasRegisteredWorktree(cloneMarkedDir, wtPathO02), true);
  assert.equal(pc.repository.run(runO02.id).worktreePath, wtPathO02, '数据库必须保留恢复路径');

  // 清理克隆 B 后测 O02b：无身份标记的克隆 C 复用原路径。
  execFileSync('git', ['-C', cloneMarkedDir, 'worktree', 'remove', '--force', wtPathO02]);
  execFileSync('git', ['-C', cloneUnmarkedDir, 'worktree', 'add', '--detach', wtPathO02, commit1]);
  writeFileSync(join(wtPathO02, 'local-note.txt'), 'keep-clone-unmarked\n', 'utf8');
  await restartStack();
  await pc.start();
  assert.equal(existsSync(join(wtPathO02, 'local-note.txt')), true, '无身份标记的克隆 C 目录与文件严禁被删除');
  assert.equal(pc.repository.run(runO02.id).worktreePath, wtPathO02);

  // 清理克隆 C 后测 O02c：普通目录复用原路径。
  execFileSync('git', ['-C', cloneUnmarkedDir, 'worktree', 'remove', '--force', wtPathO02]);
  mkdirSync(wtPathO02, { recursive: true });
  writeFileSync(join(wtPathO02, 'local-note.txt'), 'keep-plain-dir\n', 'utf8');
  await restartStack();
  await pc.start();
  assert.equal(existsSync(join(wtPathO02, 'local-note.txt')), true, '普通目录与文件严禁被删除');
  assert.equal(pc.repository.run(runO02.id).worktreePath, wtPathO02);

  // O07：旧版无 worktreeRepoId 复验记录 -> 目录消失 + 改指含相同提交的克隆 -> 保留路径；切回原仓 -> 成功清理。
  rmSync(wtPathO02, { recursive: true, force: true });
  store.run('UPDATE execution_runs SET worktree_repo_id=NULL WHERE id=?', runO02.id);
  store.run('UPDATE workspaces SET root_path=? WHERE id=?', cloneMarkedDir, ws.id);
  await restartStack();
  await pc.start();
  assert.equal(hasRegisteredWorktree(repoDir, wtPathO02), true);
  assert.equal(pc.repository.run(runO02.id).worktreePath, wtPathO02, '无标记旧记录改指同历史克隆必须保留恢复路径');

  store.run('UPDATE workspaces SET root_path=? WHERE id=?', repoDir, ws.id);
  await restartStack();
  await pc.start();
  assert.equal(pc.repository.run(runO02.id).worktreePath, null, '切回原仓后应定向清除登记并清空路径');
  assert.equal(hasRegisteredWorktree(repoDir, wtPathO02), false);

  // O08：分支引用锁冲突 -> 第一次清理保留 baseRef 且抛错；解锁后第二次清理成功删除未改指分支与 baseRef。
  const wt = new GitWorktrees(home);
  const created = await wt.createWorktree(detectGitRepo(repoDir), 'sess-o08', 'tasko081-branch', home);
  const branchSha = execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', `refs/heads/${created.worktreeBranch}`], { encoding: 'utf8' }).trim();
  const lockFile = join(repoDir, '.git', 'refs', 'heads', `${created.worktreeBranch}.lock`);
  writeFileSync(lockFile, 'locked\n', 'utf8');
  await assert.rejects(
    () => wt.removeWorktree(repoDir, created.worktreePath, created.worktreeBranch, { expectedRepoId: created.worktreeRepoId }),
    err => err?.code === 40901,
    '引用锁冲突必须显式报错保留重试机会',
  );
  const baseRef = 'refs/creaone/worktree-bases/sess-o08/tasko081-branch';
  const baseAfterLock = execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', baseRef], { encoding: 'utf8' }).trim();
  assert.equal(baseAfterLock, branchSha, '引用锁冲突时严禁删除 baseRef');
  assert.equal(
    execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', `refs/heads/${created.worktreeBranch}`], { encoding: 'utf8' }).trim(),
    branchSha,
  );
  // 解锁后重试：分支与 baseRef 一并清理干净。
  rmSync(lockFile, { force: true });
  await wt.removeWorktree(repoDir, created.worktreePath, created.worktreeBranch, { expectedRepoId: created.worktreeRepoId });
  assert.throws(() => execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', `refs/heads/${created.worktreeBranch}`], { stdio: 'ignore' }));
  assert.throws(() => execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', baseRef], { stdio: 'ignore' }));

  // O08 反例：分支引用锁冲突期间若分支被用户改指到其他提交，解锁后重试仍必须保留该分支。
  const createdMoved = await wt.createWorktree(detectGitRepo(repoDir), 'sess-o08', 'tasko082-moved', home);
  const movedLockFile = join(repoDir, '.git', 'refs', 'heads', `${createdMoved.worktreeBranch}.lock`);
  writeFileSync(movedLockFile, 'locked\n', 'utf8');
  await assert.rejects(
    () => wt.removeWorktree(repoDir, createdMoved.worktreePath, createdMoved.worktreeBranch, { expectedRepoId: createdMoved.worktreeRepoId }),
    err => err?.code === 40901,
  );
  rmSync(movedLockFile, { force: true });
  execFileSync('git', ['-C', repoDir, 'update-ref', `refs/heads/${createdMoved.worktreeBranch}`, commit1]);
  await wt.removeWorktree(repoDir, createdMoved.worktreePath, createdMoved.worktreeBranch, { expectedRepoId: createdMoved.worktreeRepoId });
  assert.equal(
    execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', `refs/heads/${createdMoved.worktreeBranch}`], { encoding: 'utf8' }).trim(),
    commit1,
    '已改指的分支解锁重试后仍必须保留',
  );
});

test('O03：预检失败后豁免写故障期间改名/暂停/删除 A，保留证据且保护 once B，恢复后收口并执行 B；真实已启动轮次迟到反例', async t => {
  for (const action of ['rename', 'pause', 'delete']) {
    const home = makeTempDir();
    let store = new Store(home);
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    let svc;
    let onceStarts = 0;
    let failWaive = true;
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    const buildSvc = () => {
      const s = new PersonalAssistantService({
        store,
        now: () => new Date(nowMs),
        fullTurnRunner: async (watch, ctx) => {
          if (watch.title.startsWith('O03-A')) {
            // 模拟启动前预绑定轮次 ID 后找不到可执行程序。
            ctx.onRuntimeTurnStarted?.({ sessionId: watch.originTopicId, turnId: `o03-pre-${action}` });
            return {
              status: 'failed', matched: false, anomaly: false,
              error: '未找到可执行程序', summary: '启动前失败',
              evidence: { sessionId: watch.originTopicId, turnId: `o03-pre-${action}` },
              usageTrackedByRuntime: true, noModelExecution: true, prestartFailed: true,
            };
          }
          onceStarts += 1;
          return {
            status: 'normal', matched: false, anomaly: false, summary: 'o03-once-ok',
            evidence: { sessionId: watch.originTopicId, turnId: `o03-b-${action}` },
            usageTrackedByRuntime: true,
          };
        },
      });
      return s;
    };
    svc = buildSvc();
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 1 });
    const wA = svc.createWatch({
      kind: 'periodic', title: `O03-A-${action}`, prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', idempotencyKey: `o03-a-${action}`,
    }).watch;
    const onceDue = new Date(nowMs).toISOString();
    const wB = svc.createWatch({
      kind: 'periodic', title: `O03-B-${action}`, prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'once', runAt: onceDue }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', enabled: false, idempotencyKey: `o03-b-${action}`,
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs - 1000).toISOString(), wA.id);
    store.run('UPDATE assistant_watches SET enabled=1, next_due_at=? WHERE id=?', onceDue, wB.id);

    // 真实 SQLite 触发器拦截 usage_state='waived' 写入。
    store.run(`
      CREATE TRIGGER fail_o03_waive BEFORE UPDATE OF usage_state ON assistant_watch_occurrences
      WHEN NEW.usage_state = 'waived'
      BEGIN
        SELECT RAISE(ABORT, 'o03_waive_write_failed');
      END;
    `);
    await assert.rejects(() => svc.tickWatches(), /o03_waive_write_failed/);
    assert.equal(svc.repository.getWatch(wB.id).enabled, true, `${action}：首次故障期间 B 必须保持启用`);
    assert.equal(onceStarts, 0);

    // 故障期间分别执行改名、暂停或删除 A。
    if (action === 'rename') {
      svc.updateWatch(wA.id, { title: 'O03-A-renamed', expectedRevision: svc.repository.getWatch(wA.id).revision });
    } else if (action === 'pause') {
      svc.updateWatch(wA.id, { enabled: false, expectedRevision: svc.repository.getWatch(wA.id).revision });
    } else {
      svc.deleteWatch(wA.id);
    }
    const occAfterOp = store.get('SELECT phase, usage_state, outcome_json FROM assistant_watch_occurrences WHERE watch_id=?', wA.id);
    assert.equal(occAfterOp.phase, 'evaluated', `${action}：豁免写入失败时严禁丢失 evaluated 阶段`);
    assert.equal(occAfterOp.usage_state, 'pending');
    assert.ok(occAfterOp.outcome_json?.includes('prestartFailed'), `${action}：必须保留 prestartFailed 证据`);

    // 解除故障并重启：A 自动收口为 abandoned/waived 且清除轮次绑定，B 自动执行恰好一次。
    store.run('DROP TRIGGER fail_o03_waive');
    failWaive = false;
    assert.equal(failWaive, false);
    await svc.close();
    store.close();
    store = new Store(home);
    svc = buildSvc();
    await svc.tickWatches();
    const occAfterRecover = store.get('SELECT phase, usage_state, runtime_turn_id FROM assistant_watch_occurrences WHERE watch_id=?', wA.id);
    assert.equal(occAfterRecover.phase, 'abandoned');
    assert.equal(occAfterRecover.usage_state, 'waived');
    assert.equal(occAfterRecover.runtime_turn_id, null);
    assert.equal(onceStarts, 1, `${action}：解除故障重启后 B 必须自动执行恰好一次`);
  }

  // 反例：已真实启动但用量迟到的守望删除后绝不可豁免或删行，迟到用量必须准确入账。
  {
    const home = makeTempDir();
    const store = new Store(home);
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    const svc = new PersonalAssistantService({ store, now: () => new Date(nowMs) });
    t.after(async () => {
      await svc.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    const topic = svc.ensureHomeTopic();
    const wReal = svc.createWatch({
      kind: 'periodic', title: 'O03-real-started', prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', idempotencyKey: 'o03-real',
    }).watch;
    const due = new Date(nowMs).toISOString();
    const occKey = `watch:${wReal.id}:${due}:gen0`;
    svc.repository.claimWatchOccurrence({ occurrenceKey: occKey, watchId: wReal.id, watchRevision: wReal.revision, scheduledFor: due }, new Date(nowMs));
    svc.repository.saveWatchOccurrenceEvaluated(occKey, {
      observedAt: due,
      outcome: { status: 'failed', matched: false, anomaly: false, usageTrackedByRuntime: true, noModelExecution: true },
      runtimeSessionId: topic.sessionId,
      runtimeTurnId: 'o03-real-turn',
    }, new Date(nowMs));
    svc.deleteWatch(wReal.id);
    const kept = store.get('SELECT phase, usage_state, runtime_turn_id FROM assistant_watch_occurrences WHERE occurrence_key=?', occKey);
    assert.ok(kept, '无 prestartFailed 标记的已启动轮次绝不可在删除时丢弃');
    assert.equal(kept.usage_state, 'pending');
    assert.equal(kept.runtime_turn_id, 'o03-real-turn');
    const obs = svc.observeTaskUsage({
      sessionId: topic.sessionId, turnId: 'o03-real-turn',
      usage: { calls: 1, inputTokens: 10, outputTokens: 5, durationMs: 20 },
    }, new Date(nowMs + 5000));
    assert.equal(obs.recorded, true);
    assert.equal(store.get('SELECT usage_state FROM assistant_watch_occurrences WHERE occurrence_key=?', occKey).usage_state, 'recorded');
  }
});

test('O04：保存 evaluated 写入失败时暂缓同批次 once B，解除故障后不重启自动恢复并执行 B', async t => {
  const home = makeTempDir();
  const store = new Store(home);
  const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
  let onceStarts = 0;
  let failSaveOnce = true;
  const svc = new PersonalAssistantService({
    store,
    now: () => new Date(nowMs),
    fullTurnRunner: async (watch, ctx) => {
      if (watch.title === 'O04-A-prestart') {
        ctx.onRuntimeTurnStarted?.({ sessionId: watch.originTopicId, turnId: 'o04-a-turn' });
        return {
          status: 'failed', matched: false, anomaly: false,
          error: '未找到可执行程序', summary: '启动前失败',
          evidence: { sessionId: watch.originTopicId, turnId: 'o04-a-turn' },
          usageTrackedByRuntime: true, noModelExecution: true, prestartFailed: true,
        };
      }
      onceStarts += 1;
      return {
        status: 'normal', matched: false, anomaly: false, summary: 'o04-once-ok',
        evidence: { sessionId: watch.originTopicId, turnId: 'o04-b-turn' },
        usageTrackedByRuntime: true,
      };
    },
  });
  const origSave = svc.repository.saveWatchOccurrenceEvaluated.bind(svc.repository);
  svc.repository.saveWatchOccurrenceEvaluated = (key, input, d) => {
    if (failSaveOnce && key.includes(wAId)) {
      failSaveOnce = false;
      throw new Error('模拟 evaluated 保存故障');
    }
    return origSave(key, input, d);
  };
  t.after(async () => {
    await svc.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
  });

  const topic = svc.ensureHomeTopic();
  svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 1 });
  const wA = svc.createWatch({
    kind: 'periodic', title: 'O04-A-prestart', prompt: 'p', originTopicId: topic.sessionId,
    rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', idempotencyKey: 'o04-a',
  }).watch;
  const wAId = wA.id;
  const onceDue = new Date(nowMs).toISOString();
  const wB = svc.createWatch({
    kind: 'periodic', title: 'O04-B-once', prompt: 'p', originTopicId: topic.sessionId,
    rule: { scheduleType: 'once', runAt: onceDue }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', enabled: false, idempotencyKey: 'o04-b',
  }).watch;
  store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs - 1000).toISOString(), wA.id);
  store.run('UPDATE assistant_watches SET enabled=1, next_due_at=? WHERE id=?', onceDue, wB.id);

  await assert.rejects(() => svc.tickWatches(), /模拟 evaluated 保存故障/);
  const bMid = svc.repository.getWatch(wB.id);
  assert.equal(bMid.enabled, true, '保存 evaluated 失败时同批次 B 必须保持启用');
  assert.equal(bMid.nextDueAt, onceDue);
  assert.equal(onceStarts, 0);

  // 不重启、不手改 B 的到期时间：再次 tickWatches 应从内存恢复 A 并豁免，同时执行 B 恰好一次。
  await svc.tickWatches();
  const occA = store.get('SELECT phase, usage_state FROM assistant_watch_occurrences WHERE watch_id=?', wA.id);
  assert.equal(occA.phase, 'settled');
  assert.equal(occA.usage_state, 'waived');
  assert.equal(onceStarts, 1);
  assert.equal(svc.repository.getWatch(wB.id).enabled, false);
});

test('O05：首次轮次绑定写失败后，跨午夜早到快照由 saveWatchOccurrenceEvaluated 同事务校正回领取日，不污染次日额度', async t => {
  const home = makeTempDir();
  let store = new Store(home);
  let nowMs = Date.parse('2026-12-28T23:59:59.000Z');
  let svc = new PersonalAssistantService({ store, now: () => new Date(nowMs) });
  t.after(async () => {
    await svc?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
  });

  const topic = svc.ensureHomeTopic();
  svc.updateProfile({ timezone: 'UTC', proactiveEnabled: true, proactiveDailyCap: 1 });
  const wA = svc.createWatch({
    kind: 'periodic', title: 'O05-midnight-A', prompt: 'p', originTopicId: topic.sessionId,
    rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', idempotencyKey: 'o05-a',
  }).watch;
  const due = new Date(nowMs).toISOString();
  const occKey = `watch:${wA.id}:${due}:gen0`;
  svc.repository.claimWatchOccurrence({ occurrenceKey: occKey, watchId: wA.id, watchRevision: wA.revision, scheduledFor: due }, new Date(nowMs));

  // 模拟首次 bindWatchOccurrenceRuntimeTurn 写入失败，且跨午夜后（29 日 00:00:01）用量快照先到并记入 29 日。
  nowMs = Date.parse('2026-12-29T00:00:01.000Z');
  svc.repository.recordUsageTurn({
    sessionId: topic.sessionId,
    turnId: 'o05-turn-a',
    kind: 'watch',
    revision: 4,
    usage: { calls: 1, inputTokens: 123, outputTokens: 45, durationMs: 200 },
  }, new Date(nowMs));
  assert.equal(
    store.get('SELECT usage_day FROM assistant_usage_turns WHERE session_id=? AND turn_id=?', topic.sessionId, 'o05-turn-a').usage_day,
    '2026-12-29',
  );

  // 保存结果时补写 runtime_session_id / runtime_turn_id -> 同事务内自动校正至领取日 2026-12-28 并保留修订 4。
  svc.repository.saveWatchOccurrenceEvaluated(occKey, {
    observedAt: new Date(nowMs).toISOString(),
    outcome: { status: 'normal', matched: false, anomaly: false, summary: 'ok', usageTrackedByRuntime: true },
    runtimeSessionId: topic.sessionId,
    runtimeTurnId: 'o05-turn-a',
  }, new Date(nowMs));

  const usageRow = store.get(
    'SELECT usage_day, usage_timezone, revision, usage_json FROM assistant_usage_turns WHERE session_id=? AND turn_id=?',
    topic.sessionId, 'o05-turn-a',
  );
  assert.equal(usageRow.usage_day, '2026-12-28', '必须校正回领取日 2026-12-28');
  assert.equal(usageRow.usage_timezone, 'UTC');
  assert.equal(usageRow.revision, 4, '校正统计日必须保留最新修订');
  assert.equal(JSON.parse(usageRow.usage_json).inputTokens, 123);
  assert.equal(
    store.get('SELECT usage_state FROM assistant_watch_occurrences WHERE occurrence_key=?', occKey).usage_state,
    'recorded',
  );

  // 重启并改时区后核验：28 日占用 1 次，29 日仍可正常执行 B。
  await svc.close();
  store.close();
  store = new Store(home);
  svc = new PersonalAssistantService({ store, now: () => new Date(nowMs) });
  svc.updateProfile({ timezone: 'Asia/Shanghai' });
  assert.equal(svc.repository.getDailyUsageSummary(new Date('2026-12-28T12:00:00.000Z')).proactiveRuns, 1);
  assert.equal(svc.canRunProactive('watch', new Date('2026-12-29T00:00:02.000Z')).allowed, true);
});

test('O06：旧版 9b87fe2 缺少键来源标记的 24 位显式键直接确认与先重放再确认均成功，M01 缺快照矛盾卡仍阻断', async t => {
  const { AssistantToolController } = await import('../src/runtime/assistant-tools.ts');

  const home = makeTempDir();
  let store = new Store(home);
  const wsA = store.createWorkspace({ name: 'O06RepoA', kind: 'coding', rootPath: makeTempDir() });
  let svc = new PersonalAssistantService({ store });
  let tools = new AssistantToolController(() => svc);
  const topic = svc.ensureHomeTopic();

  const reopen = async () => {
    await svc.close();
    store.close();
    store = new Store(home);
    svc = new PersonalAssistantService({ store });
    tools = new AssistantToolController(() => svc);
  };
  t.after(async () => {
    await svc?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(wsA.rootPath);
  });

  const stripKeySource = (draftId) => {
    const row = store.get('SELECT payload_json FROM assistant_action_drafts WHERE id=?', draftId);
    const parsed = JSON.parse(row.payload_json);
    delete parsed._idempotencyKeySource;
    store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?', JSON.stringify(parsed), draftId);
  };

  for (const mode of ['direct_confirm', 'replay_then_confirm']) {
    const key = mode === 'direct_confirm'
      ? 'proj:build:req:0123456789abcdef01234567'
      : 'proj:build:req:abcdef0123456789abcdef01';
    const title = `O06 旧版显式键-${mode}`;
    svc.updateProfile({ authorizedWorkspaceIds: [], permissionCap: 'standard' });
    const created = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId: `o06-${mode}` },
      { workspaceId: wsA.id, title, idempotencyKey: key },
    );
    assert.equal(created.status, 'awaiting_confirmation');
    // 模拟 9b87fe2：保留完整 _origin* 与 v2 指纹，仅移除 _idempotencyKeySource。
    stripKeySource(created.draft.id);

    svc.updateProfile({ authorizedWorkspaceIds: [wsA.id], permissionCap: 'standard' });
    await reopen();

    if (mode === 'replay_then_confirm') {
      const replayed = tools.requestProjectTask(
        { sessionId: topic.sessionId, turnId: `o06-${mode}` },
        { workspaceId: wsA.id, title, idempotencyKey: key },
      );
      assert.equal(replayed.duplicate, true);
      assert.equal(replayed.status, 'awaiting_confirmation');
      await reopen();
    }
    const confirmed = svc.confirmDraft(created.draft.id, { expectedRevision: created.draft.revision, workspaceId: wsA.id });
    assert.ok(confirmed.taskId, `${mode}：旧版显式键应正常确认创建任务`);
  }

  // 反例：缺少 _originDescription/_originRawDescription 的伪造矛盾旧卡仍必须报 40901。
  const badCard = svc.createDraft({
    topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
    title: 'O06 缺快照矛盾卡', summary: '目标项目未获授权，请先核对授权范围',
    payload: { description: 'O06 缺快照矛盾卡' }, idempotencyKey: 'proj:bad:req:11223344556677889900aabb',
  }).draft;
  store.run(
    'UPDATE assistant_action_drafts SET payload_json=? WHERE id=?',
    JSON.stringify({ description: 'O06 缺快照矛盾卡', _originWorkspaceId: wsA.id }),
    badCard.id,
  );
  assert.throws(
    () => svc.confirmDraft(badCard.id, { expectedRevision: badCard.revision, workspaceId: wsA.id }),
    err => err?.code === 40901,
    '缺少完整快照字段的矛盾旧卡必须继续阻断',
  );
});

test('P01：同仓库另一棵手动分支或同目标提交 detached 树复用旧路径时，重启清理严禁误删文件与引用，原树正常回收', async t => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');
  const { HarnessRegistry } = await import('../src/runtime/harnesses/registry.ts');
  const { NativeAdapter } = await import('../src/runtime/harnesses/native-adapter.ts');
  const { GitCheckpoints, detectGitRepo } = await import('../src/storage/git-checkpoints.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const { PermissionGate } = await import('../src/runtime/permission-gate.ts');
  const { DatabaseWriter } = await import('../src/storage/database-writer.ts');
  const { canonicalDirectory } = await import('../src/platform/paths.ts');

  const home = canonicalDirectory(makeTempDir());
  const parent = canonicalDirectory(makeTempDir());
  const repoDir = join(parent, 'repo');
  const movedOrigDir = join(parent, 'moved-orig');
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', repoDir]);
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
  writeFileSync(join(repoDir, 'a.txt'), 'v1\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init']);
  const commit1 = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', repoDir, 'branch', 'manual-work', commit1]);

  let store = new Store(home);
  let writer = new DatabaseWriter(home);
  const ws = store.createWorkspace({ name: 'P01Repo', kind: 'coding', rootPath: repoDir });
  let ac = new AbortController();
  let pc; let router; let queues; let assistant;
  let forceBusy = false; let busySessionId = '';
  const buildStack = () => {
    const fakeNativeLoop = { isActive: () => false, run: () => {}, close: async () => {} };
    const nativeAdapter = new NativeAdapter(fakeNativeLoop, store, {
      select: () => ({ id: 'm1', provider: { id: 'p1', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', models: ['m1'] } }),
    });
    const registry = new HarnessRegistry([nativeAdapter], () => ({}));
    const publishStack = (type, data) => { if (pc) pc.observeEvent(type, data, { authoritative: true }); };
    router = new SessionRouter({
      store, writer, native: nativeAdapter, registry,
      checkpoints: new GitCheckpoints(store, home),
      snapshots: new Snapshots(store, home),
      gate: new PermissionGate(store, () => {}),
      publish: publishStack,
    });
    queues = new MessageQueues({
      store, agent: router, publish: publishStack, hasPending: () => false, acceptsInstruction: () => false,
      isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
      checkAvailable: () => {}, startWorkflow: async () => {}, startDag: async () => {},
      editDagPrompt: () => {}, cancelQueuedDag: () => {},
      cancelQueuedExecutionRun: (runId, reason) => pc?.cancelQueuedExecutionRun(runId, reason),
    });
    assistant = new PersonalAssistantService({ store, signal: ac.signal });
    pc = new ProjectControlService({
      home, store, writer, agent: router, queues, registry, assistant, publish: publishStack,
      isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
      signal: ac.signal,
    });
  };
  const restartStack = async () => {
    pc.dispose();
    await assistant.close();
    await router.close();
    await writer.close();
    store.close();
    ac = new AbortController();
    store = new Store(home);
    writer = new DatabaseWriter(home);
    buildStack();
  };
  t.after(async () => {
    pc?.dispose();
    await assistant?.close();
    await router?.close();
    await writer?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(parent);
  });
  buildStack();

  const sess = store.createSession({ workspaceId: ws.id, title: 'P01-s', harnessId: 'creaone-native', permissionMode: 'standard' });
  const task = await pc.createTask({ workspaceId: ws.id, title: 'P01 同仓替换保护', description: 'verify' });
  store.run("UPDATE project_tasks SET status='failed' WHERE id=?", task.id);
  busySessionId = sess.id;
  forceBusy = true;
  await pc.verifyTask(task.id, {
    requestId: 'p01-r1', expectedRevision: pc.repository.task(task.id).revision,
    targetSha: commit1, assigneeKind: 'agent', assigneeId: 'creaone-native', linkedSessionId: sess.id, harnessId: 'creaone-native',
  });
  forceBusy = false;
  const run = pc.repository.taskDetail(task.id).runs[0];
  const wtPath = run.worktreePath;
  assert.ok(run.worktreeInstanceId, 'createDetachedWorktree 必须持久化单树实例身份 worktree_instance_id');
  store.run("UPDATE execution_runs SET status='running', turn_id='p01-t1', worktree_ephemeral=1 WHERE id=?", run.id);
  store.run("UPDATE session_queues SET items_json='[]', item_count=0, paused=NULL WHERE session_id=?", sess.id);

  // 场景 A：移除原树后，同仓库手动分支 manual-work 占用旧路径。
  execFileSync('git', ['-C', repoDir, 'worktree', 'remove', '--force', wtPath]);
  execFileSync('git', ['-C', repoDir, 'worktree', 'add', wtPath, 'manual-work']);
  writeFileSync(join(wtPath, 'local-note.txt'), 'manual-remove\n', 'utf8');
  await restartStack();
  await pc.start();
  assert.equal(existsSync(join(wtPath, 'local-note.txt')), true, '移除原树后手动分支文件必须保留');
  assert.equal(readFileSync(join(wtPath, 'local-note.txt'), 'utf8'), 'manual-remove\n');
  assert.equal(execFileSync('git', ['-C', repoDir, 'branch', '--list', 'manual-work'], { encoding: 'utf8' }).trim(), '+ manual-work');
  assert.equal(pc.repository.run(run.id).worktreePath, wtPath);

  // 场景 B：移动原树（保留旧管理目录）后，同仓库手动分支 manual-work 占用旧路径。
  execFileSync('git', ['-C', repoDir, 'worktree', 'remove', '--force', wtPath]);
  execFileSync('git', ['-C', repoDir, 'worktree', 'add', wtPath, 'manual-work']);
  writeFileSync(join(wtPath, 'local-note.txt'), 'manual-move\n', 'utf8');
  await restartStack();
  await pc.start();
  assert.equal(readFileSync(join(wtPath, 'local-note.txt'), 'utf8'), 'manual-move\n');
  assert.equal(pc.repository.run(run.id).worktreePath, wtPath);

  // 场景 C：移动后，同仓库、完全相同目标提交的新 detached 工作树占用旧路径（缺少原树 instanceId 标记）。
  execFileSync('git', ['-C', repoDir, 'worktree', 'remove', '--force', wtPath]);
  execFileSync('git', ['-C', repoDir, 'worktree', 'add', '--detach', wtPath, commit1]);
  writeFileSync(join(wtPath, 'local-note.txt'), 'same-commit-detached\n', 'utf8');
  await restartStack();
  await pc.start();
  assert.equal(readFileSync(join(wtPath, 'local-note.txt'), 'utf8'), 'same-commit-detached\n');
  assert.equal(pc.repository.run(run.id).worktreePath, wtPath);

  // 正常回收对照：移除手动树、重新创建带正确标记的新复验任务并正常清理。
  execFileSync('git', ['-C', repoDir, 'worktree', 'remove', '--force', wtPath]);
  assert.equal(detectGitRepo(repoDir), repoDir);
  if (existsSync(movedOrigDir)) renameSync(movedOrigDir, wtPath);
  const taskOk = await pc.createTask({ workspaceId: ws.id, title: 'P01 正常回收', description: 'verify' });
  store.run("UPDATE project_tasks SET status='failed' WHERE id=?", taskOk.id);
  forceBusy = true;
  await pc.verifyTask(taskOk.id, {
    requestId: 'p01-ok', expectedRevision: pc.repository.task(taskOk.id).revision,
    targetSha: commit1, assigneeKind: 'agent', assigneeId: 'creaone-native', linkedSessionId: sess.id, harnessId: 'creaone-native',
  });
  forceBusy = false;
  const runOk = pc.repository.taskDetail(taskOk.id).runs[0];
  store.run("UPDATE execution_runs SET status='running', turn_id='p01-ok-t', worktree_ephemeral=1 WHERE id=?", runOk.id);
  store.run("UPDATE session_queues SET items_json='[]', item_count=0, paused=NULL WHERE session_id=?", sess.id);
  await restartStack();
  await pc.start();
  assert.equal(pc.repository.run(runOk.id).worktreePath, null, '未替换的原临时工作树必须正常回收');
  assert.equal(existsSync(runOk.worktreePath), false);
  rmSync(movedOrigDir, { recursive: true, force: true });
});

test('P02：异仓库克隆替换复验路径后，SessionRouter.forget（有/无 Worker）与 GitWorktrees.cleanupSession 均保留文件并阻断误删', async t => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { OrchestratorEngine } = await import('../src/runtime/orchestrator.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');
  const { HarnessRegistry } = await import('../src/runtime/harnesses/registry.ts');
  const { NativeAdapter } = await import('../src/runtime/harnesses/native-adapter.ts');
  const { GitCheckpoints } = await import('../src/storage/git-checkpoints.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const { PermissionGate } = await import('../src/runtime/permission-gate.ts');
  const { DatabaseWriter } = await import('../src/storage/database-writer.ts');
  const { canonicalDirectory } = await import('../src/platform/paths.ts');
  const { ensureRepoIdentity, GitWorktrees } = await import('../src/storage/git-worktrees.ts');

  const home = canonicalDirectory(makeTempDir());
  const parent = canonicalDirectory(makeTempDir());
  const repoDir = join(parent, 'repo-a');
  const cloneDir = join(parent, 'clone-b');
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', repoDir]);
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
  writeFileSync(join(repoDir, 'a.txt'), 'v1\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init']);
  const commit1 = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['clone', repoDir, cloneDir]);
  ensureRepoIdentity(join(cloneDir, '.git'));

  const store = new Store(home);
  const writer = new DatabaseWriter(home);
  const ws = store.createWorkspace({ name: 'P02RepoA', kind: 'coding', rootPath: repoDir });
  const ac = new AbortController();
  const fakeNativeLoop = { isActive: () => false, run: () => {}, close: async () => {}, forget: () => {} };
  const nativeAdapter = new NativeAdapter(fakeNativeLoop, store, {
    select: () => ({ id: 'm1', provider: { id: 'p1', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', models: ['m1'] } }),
  });
  const registry = new HarnessRegistry([nativeAdapter], () => ({}));
  let pc;
  const publishStack = (type, data) => { if (pc) pc.observeEvent(type, data, { authoritative: true }); };
  const snapshots = new Snapshots(store, home);
  const checkpoints = new GitCheckpoints(store, home);
  const gate = new PermissionGate(store, () => {});
  const orchestrator = new OrchestratorEngine({
    store, registry, checkpoints, snapshots, gate, home, publish: publishStack,
    sessionActive: () => false,
    acquireWorkspaceLock: async () => () => {},
  });
  const router = new SessionRouter({
    store, writer, native: nativeAdapter, registry, checkpoints, snapshots, gate, orchestrator, publish: publishStack,
  });
  let forceBusy = false; let busySessionId = '';
  const queues = new MessageQueues({
    store, agent: router, publish: publishStack, hasPending: () => false, acceptsInstruction: () => false,
    isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
    checkAvailable: () => {}, startWorkflow: async () => {}, startDag: async () => {},
    editDagPrompt: () => {}, cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: (runId, reason) => pc?.cancelQueuedExecutionRun(runId, reason),
  });
  const assistant = new PersonalAssistantService({ store, signal: ac.signal });
  pc = new ProjectControlService({
    home, store, writer, agent: router, queues, registry, assistant, publish: publishStack,
    isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
    signal: ac.signal,
  });
  t.after(async () => {
    pc.dispose();
    await assistant.close();
    await router.close();
    await writer.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(parent);
  });

  // 1) 无 Worker 任务：复验路径被克隆 B 复用，start() 与 SessionRouter.forget() 均保留文件并阻断删会话。
  const sess = store.createSession({ workspaceId: ws.id, title: 'P02-s', harnessId: 'creaone-native', permissionMode: 'standard' });
  const task = await pc.createTask({ workspaceId: ws.id, title: 'P02 会话删除保护', description: 'verify' });
  store.run("UPDATE project_tasks SET status='failed' WHERE id=?", task.id);
  busySessionId = sess.id;
  forceBusy = true;
  await pc.verifyTask(task.id, {
    requestId: 'p02-r1', expectedRevision: pc.repository.task(task.id).revision,
    targetSha: commit1, assigneeKind: 'agent', assigneeId: 'creaone-native', linkedSessionId: sess.id, harnessId: 'creaone-native',
  });
  forceBusy = false;
  const run = pc.repository.taskDetail(task.id).runs[0];
  const wtPath = run.worktreePath;
  store.run("UPDATE execution_runs SET status='running', turn_id='p02-t1', worktree_ephemeral=1 WHERE id=?", run.id);
  store.run("UPDATE session_queues SET items_json='[]', item_count=0, paused=NULL WHERE session_id=?", sess.id);
  rmSync(wtPath, { recursive: true, force: true });
  execFileSync('git', ['-C', cloneDir, 'worktree', 'add', '--detach', wtPath, commit1]);
  writeFileSync(join(wtPath, 'local-note.txt'), 'keep-on-forget\n', 'utf8');

  await pc.start();
  let removedDb = false;
  await assert.rejects(
    () => router.forget([sess.id], () => { removedDb = true; }),
    err => err?.code === 40901,
    '无 Worker 会话存在受保护复验树时 forget 必须阻断',
  );
  assert.equal(removedDb, false);
  assert.equal(readFileSync(join(wtPath, 'local-note.txt'), 'utf8'), 'keep-on-forget\n');

  // 2) 直接将克隆路径作为 Worker 清单传给 GitWorktrees.cleanupSession -> 同样抛 40901 保留文件与登记。
  const wt = new GitWorktrees(home);
  await assert.rejects(
    () => wt.cleanupSession(sess.id, [{ repoRoot: repoDir, worktreePath: wtPath, worktreeBranch: null }], repoDir),
    err => err?.code === 40901,
    'cleanupSession 严禁绕过归属核验删除克隆工作树',
  );
  assert.equal(readFileSync(join(wtPath, 'local-note.txt'), 'utf8'), 'keep-on-forget\n');
  assert.equal(hasRegisteredWorktree(cloneDir, wtPath), true);

  // 3) 有 Worker 任务：给同一会话插入一条指向该替换目录的 Worker 记录，forget 依然保留文件并阻断删会话。
  store.createAgentTask({
    id: 'p02worker1', sessionId: sess.id, parentTurnId: 'p02-pt', masterHarness: 'creaone-native',
    workerHarness: 'creaone-native', role: 'backend', taskPrompt: 'p', mode: 'workspace_write', modelId: 'm1',
  });
  store.updateAgentTask('p02worker1', {
    status: 'completed', worktreePath: wtPath, worktreeBranch: 'creaone/wt/p02worke', baseTree: commit1,
  });
  await assert.rejects(
    () => router.forget([sess.id], () => { removedDb = true; }),
    err => err?.code === 40901,
    '有 Worker 记录指向克隆目录时 forget 也必须阻断',
  );
  assert.equal(removedDb, false);
  assert.equal(readFileSync(join(wtPath, 'local-note.txt'), 'utf8'), 'keep-on-forget\n');

  // 4) 未知子目录扫描只保留并报告，绝不盲目当成 Worker 残留删除。
  const unknownDir = join(home, 'worktrees', sess.id, 'unknown-extra-dir');
  mkdirSync(unknownDir, { recursive: true });
  writeFileSync(join(unknownDir, 'keep.txt'), 'safe\n', 'utf8');
  await wt.cleanupSession(sess.id, [], repoDir);
  assert.equal(existsSync(join(unknownDir, 'keep.txt')), true);

  // 5) 删除工作区（经 router.forget）：同样抛 40901 保留工作区记录、克隆文件与恢复信息。
  let deletedWs = false;
  await assert.rejects(
    () => router.forget(store.sessions(ws.id).map(s => s.id), () => { deletedWs = true; }),
    err => err?.code === 40901,
    '删除工作区遇到受保护复验树时必须阻断',
  );
  assert.equal(deletedWs, false);
  assert.equal(readFileSync(join(wtPath, 'local-note.txt'), 'utf8'), 'keep-on-forget\n');

  // 6) 正常对照：独立会话创建正常受管 Worker 工作树与已终态复验工作树，forget 成功删除会话且两棵树均干净回收。
  const sessOk = store.createSession({ workspaceId: ws.id, title: 'P02-ok', harnessId: 'creaone-native', permissionMode: 'standard' });
  const workerWt = await wt.createWorktree(repoDir, sessOk.id, 'p02okwt1-normal', home);
  store.createAgentTask({
    id: 'p02okwt1-normal', sessionId: sessOk.id, parentTurnId: 'p02-ok-pt', masterHarness: 'creaone-native',
    workerHarness: 'creaone-native', role: 'backend', taskPrompt: 'p', mode: 'workspace_write', modelId: 'm1',
  });
  store.updateAgentTask('p02okwt1-normal', {
    status: 'completed',
    worktreePath: workerWt.worktreePath,
    worktreeBranch: workerWt.worktreeBranch,
    baseTree: workerWt.baseTree,
    worktreeRepoId: workerWt.worktreeRepoId,
    worktreeInstanceId: workerWt.worktreeInstanceId,
  });
  const revWt = await wt.createDetachedWorktree(repoDir, sessOk.id, 'p02okrev-normal', commit1);
  const taskOk = await pc.createTask({ workspaceId: ws.id, title: 'P02 正常回收', description: 'verify' });
  store.run(
    `INSERT INTO execution_runs(
      id, task_id, trigger, job_kind, idempotency_key, workspace_id, session_id,
      worktree_id, worktree_path, worktree_repo_id, worktree_instance_id, worktree_ephemeral,
      status, created_at, updated_at
    ) VALUES ('p02-run-ok', ?, 'review', 'regression', 'p02-run-ok', ?, ?, 'p02okrev-normal', ?, ?, ?, 1, 'succeeded', ?, ?)`,
    taskOk.id, ws.id, sessOk.id, revWt.worktreePath, revWt.worktreeRepoId, revWt.worktreeInstanceId,
    new Date().toISOString(), new Date().toISOString(),
  );
  let deletedOk = false;
  await router.forget([sessOk.id], () => { deletedOk = true; store.deleteSession(sessOk.id); });
  assert.equal(deletedOk, true);
  assert.equal(existsSync(workerWt.worktreePath), false, '正常 Worker 工作树应干净移除');
  assert.equal(existsSync(revWt.worktreePath), false, '正常已终态复验工作树应干净移除');
});

test('P03 & P06：旧版自动键用返回的幂等键重试不得降级为 explicit（三种时序均仅建 1 个任务）；无关任务不阻断旧版显式键直接确认', async t => {
  const { AssistantToolController } = await import('../src/runtime/assistant-tools.ts');
  const { computeProjectTaskAutoDigest } = await import('../src/storage/personal-assistant-repository.ts');

  const home = makeTempDir();
  let store = new Store(home);
  const wsA = store.createWorkspace({ name: 'P03RepoA', kind: 'coding', rootPath: makeTempDir() });
  const wsB = store.createWorkspace({ name: 'P03RepoB', kind: 'coding', rootPath: makeTempDir() });
  let svc = new PersonalAssistantService({ store });
  let tools = new AssistantToolController(() => svc);
  const topic = svc.ensureHomeTopic();

  const reopen = async () => {
    await svc.close();
    store.close();
    store = new Store(home);
    svc = new PersonalAssistantService({ store });
    tools = new AssistantToolController(() => svc);
  };
  t.after(async () => {
    await svc?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(wsA.rootPath);
    removeTempDir(wsB.rootPath);
  });

  // P03：模拟 1d0a73c 产生的两张缺少 _idempotencyKeySource 的等价旧自动键卡（省略 modelId vs modelId: ''）。
  for (const mode of ['direct', 'retry_then_confirm', 'confirm_first_then_retry']) {
    const turnId = `p03-${mode}`;
    const title = `P03 等价旧卡-${mode}`;
    const dOmit = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: title,
      harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
    });
    const dEmpty = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: title,
      harnessId: null, providerId: null, modelId: '', modelSource: null, reasoning: null,
    });
    svc.updateProfile({ authorizedWorkspaceIds: [wsB.id], permissionCap: 'standard' });
    const c1 = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '目标项目未获授权，请先核对授权范围',
      payload: { description: title }, idempotencyKey: `proj:${turnId}:confirm:${dOmit}`,
    }).draft;
    const c2 = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '目标项目未获授权，请先核对授权范围',
      payload: { description: title, modelId: '' }, idempotencyKey: `proj:${turnId}:confirm:${dEmpty}`,
    }).draft;
    await reopen();

    let r1;
    if (mode === 'retry_then_confirm') {
      const retry = tools.requestProjectTask(
        { sessionId: topic.sessionId, turnId },
        { workspaceId: wsA.id, title, description: title, modelId: '', idempotencyKey: c2.idempotencyKey },
      );
      assert.equal(retry.duplicate, true);
      const afterRetryPayload = JSON.parse(store.get('SELECT payload_json FROM assistant_action_drafts WHERE id=?', c2.id).payload_json);
      assert.notEqual(afterRetryPayload._idempotencyKeySource, 'explicit', '重放旧自动键严禁将其降级改写为 explicit');
      r1 = svc.confirmDraft(c1.id, { expectedRevision: c1.revision, workspaceId: wsB.id });
    } else if (mode === 'confirm_first_then_retry') {
      r1 = svc.confirmDraft(c1.id, { expectedRevision: c1.revision, workspaceId: wsB.id });
      const retry = tools.requestProjectTask(
        { sessionId: topic.sessionId, turnId },
        { workspaceId: wsA.id, title, description: title, modelId: '', idempotencyKey: c2.idempotencyKey },
      );
      assert.equal(retry.duplicate, true);
      const afterRetryPayload = JSON.parse(store.get('SELECT payload_json FROM assistant_action_drafts WHERE id=?', c2.id).payload_json);
      assert.notEqual(afterRetryPayload._idempotencyKeySource, 'explicit', '先确认后重试旧自动键严禁降级为 explicit');
    } else {
      r1 = svc.confirmDraft(c1.id, { expectedRevision: c1.revision, workspaceId: wsB.id });
    }

    const r2 = svc.confirmDraft(c2.id, { expectedRevision: c2.revision, workspaceId: wsB.id });
    assert.equal(r2.duplicate, true, `${mode}：第二张必须复用第一张唯一任务`);
    assert.equal(r2.taskId, r1.taskId);
    assert.equal(store.get('SELECT count(*) AS cnt FROM project_tasks WHERE title=?', title).cnt, 1);
  }

  // P03 补充：当前版本新建自动键卡用返回的 idempotencyKey 重试时，同样绝不能将 'auto' 改写为 'explicit'。
  {
    svc.updateProfile({ authorizedWorkspaceIds: [], permissionCap: 'standard' });
    const created = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId: 'p03-curr' },
      { workspaceId: wsA.id, title: 'P03 当前卡' },
    );
    assert.equal(created.status, 'awaiting_confirmation');
    tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId: 'p03-curr' },
      { workspaceId: wsA.id, title: 'P03 当前卡', idempotencyKey: created.draft.idempotencyKey },
    );
    const p = JSON.parse(store.get('SELECT payload_json FROM assistant_action_drafts WHERE id=?', created.draft.id).payload_json);
    assert.equal(p._idempotencyKeySource, 'auto', '当前版本 auto 卡重放后必须保持 auto');
  }

  // P06：旧版 9b87fe2 缺少键来源标记的 24 位显式键待确认卡 + 同话题同前缀不同标题的已执行任务 -> 直接确认成功。
  {
    const key1 = 'proj:build:req:0123456789abcdef01234567';
    const keyOther = 'proj:build:req:fedcba9876543210fedcba98';
    svc.updateProfile({ authorizedWorkspaceIds: [], permissionCap: 'standard' });
    const card = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId: 'p06-t1' },
      { workspaceId: wsA.id, title: 'P06 目标任务', idempotencyKey: key1 },
    );
    assert.equal(card.status, 'awaiting_confirmation');
    const stripSource = (id) => {
      const row = store.get('SELECT payload_json FROM assistant_action_drafts WHERE id=?', id);
      const parsed = JSON.parse(row.payload_json);
      delete parsed._idempotencyKeySource;
      store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?', JSON.stringify(parsed), id);
    };
    stripSource(card.draft.id);

    svc.updateProfile({ authorizedWorkspaceIds: [wsA.id], permissionCap: 'standard' });
    const other = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId: 'p06-t2' },
      { workspaceId: wsA.id, title: 'P06 无关已执行任务', idempotencyKey: keyOther },
    );
    assert.equal(other.status, 'started');
    stripSource(other.draft.id);

    await reopen();
    const confirmed = svc.confirmDraft(card.draft.id, { expectedRevision: card.draft.revision, workspaceId: wsA.id });
    assert.ok(confirmed.taskId, '同前缀无关不同标题任务不得阻断旧版显式键直接确认');
    assert.notEqual(confirmed.taskId, other.taskId);
  }
});

test('P04：预检结果保存失败后改名/暂停/删除守望，恢复后 A 豁免（用量 0）且 B 自动执行恰好一次；真实启动迟到反例', async t => {
  for (const action of ['rename', 'pause', 'delete']) {
    const home = makeTempDir();
    const store = new Store(home);
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    let onceStarts = 0;
    const svc = new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      fullTurnRunner: async (watch, ctx) => {
        if (watch.title.startsWith('P04-A')) {
          ctx.onRuntimeTurnStarted?.({ sessionId: watch.originTopicId, turnId: `p04-pre-${action}` });
          return {
            status: 'failed', matched: false, anomaly: false,
            error: '未找到可执行程序', summary: '启动前失败',
            evidence: { sessionId: watch.originTopicId, turnId: `p04-pre-${action}` },
            usageTrackedByRuntime: true, noModelExecution: true, prestartFailed: true,
          };
        }
        onceStarts += 1;
        return {
          status: 'normal', matched: false, anomaly: false, summary: 'p04-once-ok',
          evidence: { sessionId: watch.originTopicId, turnId: `p04-b-${action}` },
          usageTrackedByRuntime: true,
        };
      },
    });
    t.after(async () => {
      await svc.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });

    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 1 });
    const wA = svc.createWatch({
      kind: 'periodic', title: `P04-A-${action}`, prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', idempotencyKey: `p04-a-${action}`,
    }).watch;
    const onceDue = new Date(nowMs).toISOString();
    const wB = svc.createWatch({
      kind: 'periodic', title: `P04-B-${action}`, prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'once', runAt: onceDue }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', enabled: false, idempotencyKey: `p04-b-${action}`,
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs - 1000).toISOString(), wA.id);
    store.run('UPDATE assistant_watches SET enabled=1, next_due_at=? WHERE id=?', onceDue, wB.id);

    // 仅阻断已绑定 runtime_turn_id 的 claimed 槽位写入 evaluated。
    store.run(`
      CREATE TRIGGER fail_p04_eval BEFORE UPDATE OF phase ON assistant_watch_occurrences
      WHEN OLD.phase = 'claimed' AND NEW.phase = 'evaluated' AND OLD.runtime_turn_id IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'p04_eval_write_failed');
      END;
    `);
    await assert.rejects(() => svc.tickWatches(), /p04_eval_write_failed/);
    assert.equal(svc.repository.getWatch(wB.id).enabled, true);
    assert.equal(onceStarts, 0);

    if (action === 'rename') {
      svc.updateWatch(wA.id, { title: 'P04-A-renamed', expectedRevision: svc.repository.getWatch(wA.id).revision });
    } else if (action === 'pause') {
      svc.updateWatch(wA.id, { enabled: false, expectedRevision: svc.repository.getWatch(wA.id).revision });
    } else {
      svc.deleteWatch(wA.id);
    }

    // 解除故障并再次 tickWatches：A 自动收口为 abandoned/waived 并清除轮次绑定，B 自动执行恰好一次并占自身 1 次额度。
    store.run('DROP TRIGGER fail_p04_eval');
    await svc.tickWatches();
    const occA = store.get('SELECT phase, usage_state, runtime_turn_id FROM assistant_watch_occurrences WHERE watch_id=?', wA.id);
    assert.equal(occA.phase, 'abandoned', `${action}：A 恢复后应标记 abandoned`);
    assert.equal(occA.usage_state, 'waived', `${action}：A 恢复后必须豁免不占当日额度`);
    assert.equal(occA.runtime_turn_id, null, `${action}：A 豁免后应清除未启动的轮次绑定`);
    assert.equal(onceStarts, 1, `${action}：B 必须自动执行恰好一次`);
    assert.equal(svc.repository.getDailyUsageSummary(new Date(nowMs)).proactiveRuns, 1, `${action}：当日唯一主动额度占用必须来自 B`);
    assert.equal(
      store.get("SELECT count(*) AS cnt FROM assistant_watch_occurrences WHERE watch_id=? AND usage_state='pending'", wA.id).cnt,
      0,
    );
    assert.equal(
      store.get("SELECT count(*) AS cnt FROM assistant_watch_occurrences WHERE watch_id=? AND usage_state='pending'", wB.id).cnt,
      1,
    );
  }

  // 反例：已真实启动模型、用量迟到（无 prestartFailed）时，保存 evaluated 失败期间改名或删除 A，
  // 恢复后 A 必须保持 abandoned/pending 且保留 runtime_turn_id，迟到用量准确入账为 recorded。
  for (const action of ['rename', 'delete']) {
    const home = makeTempDir();
    const store = new Store(home);
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    const turnId = `p04-real-late-${action}`;
    const svc = new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      fullTurnRunner: async (watch, ctx) => {
        ctx.onRuntimeTurnStarted?.({ sessionId: watch.originTopicId, turnId });
        return {
          status: 'normal', matched: false, anomaly: false, summary: 'real-started',
          evidence: { sessionId: watch.originTopicId, turnId },
          usageTrackedByRuntime: true,
        };
      },
    });
    t.after(async () => {
      await svc.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 1 });
    const wA = svc.createWatch({
      kind: 'periodic', title: `P04-Real-${action}`, prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', idempotencyKey: `p04-real-${action}`,
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs - 1000).toISOString(), wA.id);
    store.run(`
      CREATE TRIGGER fail_p04_real_eval BEFORE UPDATE OF phase ON assistant_watch_occurrences
      WHEN OLD.phase = 'claimed' AND NEW.phase = 'evaluated' AND OLD.runtime_turn_id IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'p04_real_eval_failed');
      END;
    `);
    await assert.rejects(() => svc.tickWatches(), /p04_real_eval_failed/);
    if (action === 'rename') {
      svc.updateWatch(wA.id, { title: 'P04-Real-renamed', expectedRevision: svc.repository.getWatch(wA.id).revision });
    } else {
      svc.deleteWatch(wA.id);
    }
    store.run('DROP TRIGGER fail_p04_real_eval');
    await svc.tickWatches();
    const kept = store.get('SELECT phase, usage_state, runtime_turn_id FROM assistant_watch_occurrences WHERE watch_id=?', wA.id);
    assert.equal(kept.phase, 'abandoned');
    assert.equal(kept.usage_state, 'pending', `${action}：真实已启动轮次用量未到账时绝不可豁免`);
    assert.equal(kept.runtime_turn_id, turnId);
    const late = svc.observeTaskUsage({
      sessionId: topic.sessionId, turnId,
      usage: { calls: 1, inputTokens: 66, outputTokens: 11, durationMs: 120 },
    }, new Date(nowMs + 5000));
    assert.equal(late.recorded, true);
    assert.equal(
      store.get('SELECT usage_state FROM assistant_watch_occurrences WHERE watch_id=?', wA.id).usage_state,
      'recorded',
    );
  }
});

test('P05：跨午夜轮次绑定持续失败期间改名或删除 A，不记 0-token 假账且不阻断 B，恢复后仅在领取日保留真实轮次用量', async t => {
  for (const action of ['rename', 'delete']) {
    const home = makeTempDir();
    let store = new Store(home);
    let nowMs = Date.parse('2026-12-28T23:59:59.000Z');
    let bStarts = 0;
    let svc;
    const buildSvc = () => new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      fullTurnRunner: async (watch, ctx) => {
        if (watch.title.startsWith('P05-A')) {
          const turnId = `p05-a-turn-${action}`;
          ctx.onRuntimeTurnStarted?.({ sessionId: watch.originTopicId, turnId });
          // 推进跨午夜并模拟真实用量先按次日 29 日落库。
          nowMs = Date.parse('2026-12-29T00:00:01.000Z');
          svc.repository.recordUsageTurn({
            sessionId: watch.originTopicId,
            turnId,
            kind: 'watch',
            usage: { calls: 1, inputTokens: 88, outputTokens: 22, durationMs: 300 },
          }, new Date(nowMs));
          return {
            status: 'normal', matched: false, anomaly: false, summary: 'p05-a-done',
            evidence: { sessionId: watch.originTopicId, turnId },
            usageTrackedByRuntime: true,
          };
        }
        bStarts += 1;
        return {
          status: 'normal', matched: false, anomaly: false, summary: 'p05-b-done',
          evidence: { sessionId: watch.originTopicId, turnId: `p05-b-turn-${action}` },
          usageTrackedByRuntime: true,
        };
      },
    });
    svc = buildSvc();
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });

    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ timezone: 'UTC', proactiveEnabled: true, proactiveDailyCap: 1 });
    const wA = svc.createWatch({
      kind: 'periodic', title: `P05-A-${action}`, prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', idempotencyKey: `p05-a-${action}`,
    }).watch;
    const bDue = '2026-12-29T00:00:00.000Z';
    const wB = svc.createWatch({
      kind: 'periodic', title: `P05-B-${action}`, prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'once', runAt: bDue }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', enabled: false, idempotencyKey: `p05-b-${action}`,
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs - 1000).toISOString(), wA.id);
    store.run('UPDATE assistant_watches SET enabled=1, next_due_at=? WHERE id=?', bDue, wB.id);

    // 阻止将空的 runtime_turn_id 写成非空（同时覆盖首次绑定与保存结果补绑）。
    store.run(`
      CREATE TRIGGER fail_p05_bind BEFORE UPDATE OF runtime_turn_id ON assistant_watch_occurrences
      WHEN OLD.runtime_turn_id IS NULL AND NEW.runtime_turn_id IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'p05_bind_blocked');
      END;
    `);
    await assert.rejects(() => svc.tickWatches(), /p05_bind_blocked/);

    if (action === 'rename') {
      svc.updateWatch(wA.id, { title: 'P05-A-renamed', expectedRevision: svc.repository.getWatch(wA.id).revision });
    } else {
      svc.deleteWatch(wA.id);
    }

    // 确认没有生成 occurrenceKey 0-token 假账。
    const fakeRows = store.all("SELECT * FROM assistant_usage_turns WHERE turn_id LIKE 'watch:%'");
    assert.equal(fakeRows.length, 0, `${action}：严禁生成 0-token 计划时点假账`);

    // 解除故障并再次 tickWatches：A 的真实轮次校正回 28 日，B 在 29 日正常执行一次。
    store.run('DROP TRIGGER fail_p05_bind');
    await svc.tickWatches();
    const aUsage = store.get('SELECT usage_day, usage_json FROM assistant_usage_turns WHERE turn_id=?', `p05-a-turn-${action}`);
    assert.equal(aUsage.usage_day, '2026-12-28', `${action}：A 的真实轮次必须归回领取日 2026-12-28`);
    assert.equal(JSON.parse(aUsage.usage_json).inputTokens, 88);
    assert.equal(bStarts, 1, `${action}：次日 B 必须正常执行恰好一次`);
    assert.equal(store.all("SELECT * FROM assistant_usage_turns WHERE turn_id LIKE 'watch:%'").length, 0);

    // 重启核验两天数据不变。
    await svc.close();
    store.close();
    store = new Store(home);
    svc = buildSvc();
    assert.equal(store.get('SELECT usage_day FROM assistant_usage_turns WHERE turn_id=?', `p05-a-turn-${action}`).usage_day, '2026-12-28');
  }
});

test('P07：基线引用锁冲突时，创建原子回滚零分支残留，清理显式报错保留重试记录，解锁后均成功；已有同名分支原子拒绝', async t => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const { dirname, join } = await import('node:path');
  const { canonicalDirectory } = await import('../src/platform/paths.ts');
  const { detectGitRepo } = await import('../src/storage/git-checkpoints.ts');
  const { GitWorktrees } = await import('../src/storage/git-worktrees.ts');

  const home = canonicalDirectory(makeTempDir());
  const repoDir = canonicalDirectory(makeTempDir());
  execFileSync('git', ['init', '-b', 'main', repoDir]);
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
  writeFileSync(join(repoDir, 'a.txt'), 'init\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init']);
  const initSha = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  t.after(() => {
    removeTempDir(home);
    removeTempDir(repoDir);
  });

  const wt = new GitWorktrees(home);
  const repo = detectGitRepo(repoDir);

  // 1) 创建时锁定 baseRef -> 原子失败且零分支、零工作树残留；解锁后同 ID 再建成功。
  const taskId = 'p07task1-create';
  const baseLockPath = join(repoDir, '.git', 'refs', 'creaone', 'worktree-bases', 'sess-p07', `${taskId}.lock`);
  mkdirSync(dirname(baseLockPath), { recursive: true });
  writeFileSync(baseLockPath, 'locked\n', 'utf8');
  await assert.rejects(() => wt.createWorktree(repo, 'sess-p07', taskId, home));
  assert.equal(execFileSync('git', ['-C', repoDir, 'branch', '--list', 'creaone/wt/p07task1'], { encoding: 'utf8' }).trim(), '', '创建锁冲突不得遗留分支');
  assert.equal(existsSync(join(home, 'worktrees', 'sess-p07', taskId)), false);
  rmSync(baseLockPath, { force: true });
  const created = await wt.createWorktree(repo, 'sess-p07', taskId, home);
  assert.equal(existsSync(created.worktreePath), true);

  // 2) 清理时锁定 baseRef -> 显式抛 40901 保留重试记录；解锁后再次清理彻底删除。
  writeFileSync(baseLockPath, 'locked\n', 'utf8');
  await assert.rejects(
    () => wt.removeWorktree(repo, created.worktreePath, created.worktreeBranch, {
      expectedRepoId: created.worktreeRepoId,
      expectedWorktreeId: created.worktreeInstanceId,
    }),
    err => err?.code === 40901,
    '基线引用删除被锁时必须显式报错',
  );
  const baseRef = `refs/creaone/worktree-bases/sess-p07/${taskId}`;
  assert.ok(execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', baseRef], { encoding: 'utf8' }).trim());
  rmSync(baseLockPath, { force: true });
  await wt.removeWorktree(repo, created.worktreePath, created.worktreeBranch, {
    expectedRepoId: created.worktreeRepoId,
    expectedWorktreeId: created.worktreeInstanceId,
  });
  assert.throws(() => execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', baseRef], { stdio: 'ignore' }));

  // 3) 反例：已有同名分支时原子拒绝且保留既有分支不变。
  const clashId = 'p07clash-branch';
  execFileSync('git', ['-C', repoDir, 'branch', 'creaone/wt/p07clash', initSha]);
  await assert.rejects(() => wt.createWorktree(repo, 'sess-p07', clashId, home));
  assert.equal(execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', 'refs/heads/creaone/wt/p07clash'], { encoding: 'utf8' }).trim(), initSha);
});

test('Q01：删会话或删工作区被拒时零部分删除（排队复验/克隆占用/跨会话正反序），目录消失且改指克隆保留原路径', async t => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');
  const { OrchestratorEngine } = await import('../src/runtime/orchestrator.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');
  const { HarnessRegistry } = await import('../src/runtime/harnesses/registry.ts');
  const { NativeAdapter } = await import('../src/runtime/harnesses/native-adapter.ts');
  const { GitCheckpoints, detectGitRepo } = await import('../src/storage/git-checkpoints.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const { PermissionGate } = await import('../src/runtime/permission-gate.ts');
  const { DatabaseWriter } = await import('../src/storage/database-writer.ts');
  const { canonicalDirectory } = await import('../src/platform/paths.ts');
  const { ensureRepoIdentity, GitWorktrees } = await import('../src/storage/git-worktrees.ts');

  const home = canonicalDirectory(makeTempDir());
  const parent = canonicalDirectory(makeTempDir());
  const repoDir = join(parent, 'repo-a');
  const cloneDir = join(parent, 'clone-b');
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main', repoDir]);
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
  writeFileSync(join(repoDir, 'a.txt'), 'v1\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init']);
  const commit1 = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['clone', repoDir, cloneDir]);
  ensureRepoIdentity(join(cloneDir, '.git'));

  const store = new Store(home);
  const writer = new DatabaseWriter(home);
  const ws = store.createWorkspace({ name: 'Q01RepoA', kind: 'coding', rootPath: repoDir });
  const ac = new AbortController();
  const fakeNativeLoop = { isActive: () => false, run: () => {}, close: async () => {}, forget: () => {} };
  const nativeAdapter = new NativeAdapter(fakeNativeLoop, store, {
    select: () => ({ id: 'm1', provider: { id: 'p1', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', models: ['m1'] } }),
  });
  const registry = new HarnessRegistry([nativeAdapter], () => ({}));
  let pc;
  const publishStack = (type, data) => { if (pc) pc.observeEvent(type, data, { authoritative: true }); };
  const snapshots = new Snapshots(store, home);
  const checkpoints = new GitCheckpoints(store, home);
  const gate = new PermissionGate(store, () => {});
  const orchestrator = new OrchestratorEngine({
    store, registry, checkpoints, snapshots, gate, home, publish: publishStack,
    sessionActive: () => false,
    acquireWorkspaceLock: async () => () => {},
  });
  const router = new SessionRouter({
    store, writer, native: nativeAdapter, registry, checkpoints, snapshots, gate, orchestrator, publish: publishStack,
  });
  let forceBusy = false; let busySessionId = '';
  const queues = new MessageQueues({
    store, agent: router, publish: publishStack, hasPending: () => false, acceptsInstruction: () => false,
    isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
    checkAvailable: () => {}, startWorkflow: async () => {}, startDag: async () => {},
    editDagPrompt: () => {}, cancelQueuedDag: () => {},
    cancelQueuedExecutionRun: (runId, reason) => pc?.cancelQueuedExecutionRun(runId, reason),
  });
  const assistant = new PersonalAssistantService({ store, signal: ac.signal });
  pc = new ProjectControlService({
    home, store, writer, agent: router, queues, registry, assistant, publish: publishStack,
    isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
    signal: ac.signal,
  });
  const wt = new GitWorktrees(home);
  t.after(async () => {
    pc.dispose();
    await assistant.close();
    await router.close();
    await writer.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(parent);
  });

  const makeWorker = async (sessId, taskId, content) => {
    const w = await wt.createWorktree(detectGitRepo(repoDir), sessId, taskId, home);
    writeFileSync(join(w.worktreePath, 'result.txt'), content, 'utf8');
    store.createAgentTask({
      id: taskId, sessionId: sessId, parentTurnId: `${taskId}-pt`, masterHarness: 'creaone-native',
      workerHarness: 'creaone-native', role: 'backend', taskPrompt: 'p', mode: 'workspace_write', modelId: 'm1',
    });
    store.updateAgentTask(taskId, {
      status: 'completed',
      worktreePath: w.worktreePath,
      worktreeBranch: w.worktreeBranch,
      baseTree: w.baseTree,
      worktreeRepoId: w.worktreeRepoId,
      worktreeInstanceId: w.worktreeInstanceId,
    });
    return w;
  };

  // 场景 1：同会话有已完成 Worker + 排队中复验 -> forget 抛 40901 且 Worker 文件/分支/登记均完整保留。
  {
    const sess = store.createSession({ workspaceId: ws.id, title: 'Q01-queued', harnessId: 'creaone-native', permissionMode: 'standard' });
    const worker = await makeWorker(sess.id, 'q01wk001-queued', 'keep-queued\n');
    const task = await pc.createTask({ workspaceId: ws.id, title: 'Q01 排队复验', description: 'verify' });
    store.run("UPDATE project_tasks SET status='failed' WHERE id=?", task.id);
    busySessionId = sess.id;
    forceBusy = true;
    await pc.verifyTask(task.id, {
      requestId: 'q01-r1', expectedRevision: pc.repository.task(task.id).revision,
      targetSha: commit1, assigneeKind: 'agent', assigneeId: 'creaone-native', linkedSessionId: sess.id, harnessId: 'creaone-native',
    });
    forceBusy = false;
    let deleted = false;
    await assert.rejects(() => router.forget([sess.id], () => { deleted = true; }), err => err?.code === 40901);
    assert.equal(deleted, false);
    assert.equal(readFileSync(join(worker.worktreePath, 'result.txt'), 'utf8'), 'keep-queued\n');
    assert.equal(hasRegisteredWorktree(repoDir, worker.worktreePath), true);
    assert.equal(execFileSync('git', ['-C', repoDir, 'branch', '--list', worker.worktreeBranch], { encoding: 'utf8' }).trim(), `+ ${worker.worktreeBranch}`);
  }

  // 场景 2：同会话有已完成 Worker + 已终态复验路径被克隆占用 -> forget 抛 40901 且两边文件均完整保留。
  {
    const sess = store.createSession({ workspaceId: ws.id, title: 'Q01-clone', harnessId: 'creaone-native', permissionMode: 'standard' });
    const worker = await makeWorker(sess.id, 'q01wk002-clone', 'keep-worker-clone\n');
    const rev = await wt.createDetachedWorktree(detectGitRepo(repoDir), sess.id, 'q01rev02-clone', commit1);
    const task = await pc.createTask({ workspaceId: ws.id, title: 'Q01 克隆复验', description: 'verify' });
    store.run(
      `INSERT INTO execution_runs(
        id, task_id, trigger, job_kind, idempotency_key, workspace_id, session_id,
        worktree_id, worktree_path, worktree_repo_id, worktree_instance_id, worktree_ephemeral,
        status, created_at, updated_at
      ) VALUES ('q01-run-clone', ?, 'review', 'regression', 'q01-run-clone', ?, ?, 'q01rev02-clone', ?, ?, ?, 1, 'succeeded', ?, ?)`,
      task.id, ws.id, sess.id, rev.worktreePath, rev.worktreeRepoId, rev.worktreeInstanceId,
      new Date().toISOString(), new Date().toISOString(),
    );
    rmSync(rev.worktreePath, { recursive: true, force: true });
    execFileSync('git', ['-C', cloneDir, 'worktree', 'add', '--detach', rev.worktreePath, commit1]);
    writeFileSync(join(rev.worktreePath, 'local-note.txt'), 'keep-clone-note\n', 'utf8');

    let deleted = false;
    await assert.rejects(() => router.forget([sess.id], () => { deleted = true; }), err => err?.code === 40901);
    assert.equal(deleted, false);
    assert.equal(readFileSync(join(worker.worktreePath, 'result.txt'), 'utf8'), 'keep-worker-clone\n');
    assert.equal(readFileSync(join(rev.worktreePath, 'local-note.txt'), 'utf8'), 'keep-clone-note\n');

    // 场景 3：跨会话删除工作区（正反顺序均测试）：受保护复验会话绝不能导致另一会话的 Worker 被先删掉。
    const sessW = store.createSession({ workspaceId: ws.id, title: 'Q01-ws-worker', harnessId: 'creaone-native', permissionMode: 'standard' });
    const otherWorker = await makeWorker(sessW.id, 'q01wk003-other', 'keep-other-session\n');
    for (const ids of [[sessW.id, sess.id], [sess.id, sessW.id]]) {
      let deletedWs = false;
      await assert.rejects(() => router.forget(ids, () => { deletedWs = true; }), err => err?.code === 40901);
      assert.equal(deletedWs, false);
      assert.equal(readFileSync(join(otherWorker.worktreePath, 'result.txt'), 'utf8'), 'keep-other-session\n');
      assert.equal(readFileSync(join(rev.worktreePath, 'local-note.txt'), 'utf8'), 'keep-clone-note\n');
    }
  }

  // 场景 4：已终态复验目录消失 + 工作区改指另一克隆后删除会话 -> 必须报 40901 且保留原路径与原仓库登记，切回原仓后成功清理。
  {
    const sess = store.createSession({ workspaceId: ws.id, title: 'Q01-missing', harnessId: 'creaone-native', permissionMode: 'standard' });
    const rev = await wt.createDetachedWorktree(detectGitRepo(repoDir), sess.id, 'q01rev04-missing', commit1);
    const task = await pc.createTask({ workspaceId: ws.id, title: 'Q01 消失复验', description: 'verify' });
    store.run(
      `INSERT INTO execution_runs(
        id, task_id, trigger, job_kind, idempotency_key, workspace_id, session_id,
        worktree_id, worktree_path, worktree_repo_id, worktree_instance_id, worktree_ephemeral,
        status, created_at, updated_at
      ) VALUES ('q01-run-miss', ?, 'review', 'regression', 'q01-run-miss', ?, ?, 'q01rev04-missing', ?, ?, ?, 1, 'succeeded', ?, ?)`,
      task.id, ws.id, sess.id, rev.worktreePath, rev.worktreeRepoId, rev.worktreeInstanceId,
      new Date().toISOString(), new Date().toISOString(),
    );
    rmSync(rev.worktreePath, { recursive: true, force: true });
    store.run('UPDATE workspaces SET root_path=? WHERE id=?', cloneDir, ws.id);
    let deleted = false;
    await assert.rejects(() => router.forget([sess.id], () => { deleted = true; }), err => err?.code === 40901);
    assert.equal(deleted, false);
    assert.equal(store.get('SELECT worktree_path FROM execution_runs WHERE id=?', 'q01-run-miss').worktree_path, rev.worktreePath, '不可核实时严禁清空运行路径');
    assert.equal(hasRegisteredWorktree(repoDir, rev.worktreePath), true);

    store.run('UPDATE workspaces SET root_path=? WHERE id=?', repoDir, ws.id);
    await router.forget([sess.id], () => { deleted = true; store.deleteSession(sess.id); });
    assert.equal(deleted, true);
    assert.equal(store.get('SELECT worktree_path FROM execution_runs WHERE id=?', 'q01-run-miss').worktree_path, null);
    assert.equal(hasRegisteredWorktree(repoDir, rev.worktreePath), false);
  }
});

test('Q02：createWorktree 在预检后并发出现普通目录或同仓 detached 树时，失败回滚严禁误删目标目录', async t => {
  const { existsSync, mkdirSync, readFileSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { canonicalDirectory } = await import('../src/platform/paths.ts');
  const { detectGitRepo } = await import('../src/storage/git-checkpoints.ts');
  const { GitWorktrees } = await import('../src/storage/git-worktrees.ts');

  const home = canonicalDirectory(makeTempDir());
  const repoDir = canonicalDirectory(makeTempDir());
  const binDir = canonicalDirectory(makeTempDir());
  execFileSync('git', ['init', '-b', 'main', repoDir]);
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
  writeFileSync(join(repoDir, 'a.txt'), 'init\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init']);
  const initSha = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const realGit = resolveCliExecutable('git');
  assert.ok(realGit, '测试环境必须存在 git 可执行文件');
  t.after(() => {
    removeTempDir(home);
    removeTempDir(repoDir);
    removeTempDir(binDir);
  });

  const wt = new GitWorktrees(home);
  const repo = detectGitRepo(repoDir);

  // 1) 调用前已存在普通目录 -> 拒绝创建且文件完好保留。
  {
    const taskId = 'q02pre01-plain';
    const targetPath = join(home, 'worktrees', 'sess-q02', taskId);
    mkdirSync(targetPath, { recursive: true });
    writeFileSync(join(targetPath, 'keep.txt'), 'preexisting\n', 'utf8');
    await assert.rejects(() => wt.createWorktree(repo, 'sess-q02', taskId, home));
    assert.equal(readFileSync(join(targetPath, 'keep.txt'), 'utf8'), 'preexisting\n');
  }

  // 2) 通过首次检查后、git worktree add 前并发出现普通目录 / 同仓 detached 树。
  for (const kind of ['plain', 'detached']) {
    const taskId = kind === 'plain' ? 'q02race1-plain' : 'q02race2-detach';
    const targetPath = join(home, 'worktrees', 'sess-q02', taskId);
    const branch = `creaone/wt/${taskId.slice(0, 8)}`;
    const baseRef = `refs/creaone/worktree-bases/sess-q02/${taskId}`;
    const iterBinDir = join(binDir, kind);
    mkdirSync(iterBinDir, { recursive: true });
    const flagFile = join(binDir, `injected-${kind}`);
    const injectSnippet = kind === 'plain'
      ? `mkdirSync(${JSON.stringify(targetPath)}, { recursive: true });\n      writeFileSync(join(${JSON.stringify(targetPath)}, 'note.txt'), 'keep-plain\\n', 'utf8');`
      : `const add = spawnSync(realGit, ['-C', ${JSON.stringify(repoDir)}, 'worktree', 'add', '--detach', ${JSON.stringify(targetPath)}, ${JSON.stringify(initSha)}], { stdio: 'ignore' });\n      if (add.status !== 0) process.exit(add.status ?? 1);\n      writeFileSync(join(${JSON.stringify(targetPath)}, 'note.txt'), 'keep-detach\\n', 'utf8');`;
    const wrapperSource = `'use strict';
const { spawnSync } = require('node:child_process');
const { existsSync, mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const realGit = ${JSON.stringify(realGit)};
const flagFile = ${JSON.stringify(flagFile)};
const args = process.argv.slice(2);
const matchIndex = args.findIndex((arg, idx) => arg === 'update-ref' && args[idx + 1] === '--stdin');
if (matchIndex !== -1 && !existsSync(flagFile)) {
  const res = spawnSync(realGit, args, { stdio: 'inherit' });
  if (res.status === 0) {
    ${injectSnippet}
    writeFileSync(flagFile, ${JSON.stringify(`injected:${kind}`)}, 'utf8');
  }
  process.exit(res.status ?? 1);
}
const res = spawnSync(realGit, args, { stdio: 'inherit' });
process.exit(res.status ?? 1);
`;
    writeNodeCli(iterBinDir, 'git', wrapperSource);
    // 在独立子进程中运行，确保 git-checkpoints.ts 首次解析 git 时命中临时 PATH 包装脚本。
    const script = `
      import assert from 'node:assert/strict';
      import { GitWorktrees } from './src/storage/git-worktrees.ts';
      const wt = new GitWorktrees(${JSON.stringify(home)});
      let err;
      try {
        await wt.createWorktree(${JSON.stringify(repoDir)}, 'sess-q02', ${JSON.stringify(taskId)}, ${JSON.stringify(home)});
      } catch (e) {
        err = e;
      }
      assert.ok(err, 'createWorktree 必须失败');
      process.stdout.write(JSON.stringify({ code: err?.code ?? null, message: String(err?.message ?? err) }));
    `;
    let errInfo = { code: null, message: '' };
    const { fileURLToPath } = await import('node:url');
    const repoCwd = fileURLToPath(new URL('..', import.meta.url));
    try {
      const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: repoCwd,
        env: withPrependedPath(process.env, iterBinDir),
        encoding: 'utf8',
      });
      errInfo = JSON.parse(stdout);
    } finally {
      removeTempDir(iterBinDir);
    }
    assert.equal(existsSync(flagFile), true, `${kind}：必须命中 update-ref --stdin 并发注入点（实际错误：${errInfo.message}）`);
    assert.equal(readFileSync(flagFile, 'utf8'), `injected:${kind}`, `${kind}：必须真实完成故障注入`);
    assert.notEqual(errInfo.code, 'EINVAL', `${kind}：不得因夹具启动异常误判失败（实际错误：${errInfo.message}）`);
    assert.equal(existsSync(join(targetPath, 'note.txt')), true, `${kind}：并发出现的目录与文件严禁被回滚误删（实际错误：${errInfo.message}）`);
    assert.equal(readFileSync(join(targetPath, 'note.txt'), 'utf8'), kind === 'plain' ? 'keep-plain\n' : 'keep-detach\n');
    assert.equal(execFileSync('git', ['-C', repoDir, 'branch', '--list', branch], { encoding: 'utf8' }).trim(), '', `${kind}：本次创建的分支必须干净回滚`);
    assert.throws(() => execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', baseRef], { stdio: 'ignore' }), `${kind}：本次创建的 baseRef 必须干净回滚`);
    if (kind === 'detached') {
      assert.equal(hasRegisteredWorktree(repoDir, targetPath), true);
      execFileSync('git', ['-C', repoDir, 'worktree', 'remove', '--force', targetPath]);
    }
  }

  // 3) 正常建树对照：不发生并发替换时正常建树并写入单树标记。
  {
    const ok = await wt.createWorktree(repo, 'sess-q02', 'q02ok001-normal', home);
    assert.equal(existsSync(ok.worktreePath), true);
    assert.ok(ok.worktreeInstanceId);
    await wt.removeWorktree(repo, ok.worktreePath, ok.worktreeBranch, {
      expectedRepoId: ok.worktreeRepoId,
      expectedWorktreeId: ok.worktreeInstanceId,
    });
    assert.equal(existsSync(ok.worktreePath), false);
  }
});

test('Q03：守望评估或轮次绑定写入失败后改名/删除并重启，独立恢复证据表保证零假账、准确豁免与校正回领取日', async t => {
  // 1) 预检失败 + 阻写 evaluated -> 覆盖「故障持续到重启」与「删除后解除故障立即正常 close() 再重启」两种时序。
  for (const mode of ['restart_while_broken', 'unblock_close_restart']) {
    const home = makeTempDir();
    let store = new Store(home);
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    let bStarts = 0;
    let svc;
    const buildSvc = () => new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      fullTurnRunner: async (watch, ctx) => {
        if (watch.title.startsWith('Q03-A')) {
          ctx.onRuntimeTurnStarted?.({ sessionId: watch.originTopicId, turnId: `q03-pre-${mode}` });
          return {
            status: 'failed', matched: false, anomaly: false,
            error: '未找到可执行程序', summary: '启动前失败',
            evidence: { sessionId: watch.originTopicId, turnId: `q03-pre-${mode}` },
            usageTrackedByRuntime: true, noModelExecution: true, prestartFailed: true,
          };
        }
        bStarts += 1;
        return {
          status: 'normal', matched: false, anomaly: false, summary: 'q03-b-ok',
          evidence: { sessionId: watch.originTopicId, turnId: `q03-b-${mode}` },
          usageTrackedByRuntime: true,
        };
      },
    });
    svc = buildSvc();
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 1 });
    const wA = svc.createWatch({
      kind: 'periodic', title: `Q03-A-${mode}`, prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', idempotencyKey: `q03-a-${mode}`,
    }).watch;
    const onceDue = new Date(nowMs).toISOString();
    const wB = svc.createWatch({
      kind: 'periodic', title: `Q03-B-${mode}`, prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'once', runAt: onceDue }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', enabled: false, idempotencyKey: `q03-b-${mode}`,
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs - 1000).toISOString(), wA.id);
    store.run('UPDATE assistant_watches SET enabled=1, next_due_at=? WHERE id=?', onceDue, wB.id);
    store.run(`
      CREATE TRIGGER fail_q03_eval BEFORE UPDATE OF phase ON assistant_watch_occurrences
      WHEN OLD.phase = 'claimed' AND NEW.phase = 'evaluated' AND OLD.runtime_turn_id IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'q03_eval_blocked');
      END;
    `);
    await assert.rejects(() => svc.tickWatches(), /q03_eval_blocked/);
    svc.deleteWatch(wA.id);
    assert.equal(store.all('SELECT * FROM assistant_watch_recovery_evidence WHERE watch_id=?', wA.id).length, 1, '故障期间删除守望必须保留独立恢复证据');

    if (mode === 'unblock_close_restart') {
      store.run('DROP TRIGGER fail_q03_eval');
    }
    await svc.close();
    store.close();
    store = new Store(home);
    if (mode === 'restart_while_broken') {
      store.run('DROP TRIGGER fail_q03_eval');
    }
    svc = buildSvc();
    await svc.tickWatches();
    assert.equal(store.get('SELECT usage_state FROM assistant_watch_occurrences WHERE watch_id=?', wA.id).usage_state, 'waived');
    assert.equal(bStarts, 1, `${mode}：重启对账后 B 必须自动执行恰好一次`);
    assert.equal(store.all('SELECT * FROM assistant_watch_recovery_evidence WHERE watch_id=?', wA.id).length, 0);
  }

  // 2) 跨午夜 + 阻写 runtime_turn_id -> 删除 A 后关闭重启，仍将真实用量校正回 28 日且零 watch: 假账。
  for (const mode of ['restart_while_broken', 'unblock_close_restart']) {
    const home = makeTempDir();
    let store = new Store(home);
    let nowMs = Date.parse('2026-12-28T23:59:59.000Z');
    let bStarts = 0;
    let svc;
    const buildSvc = () => new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      fullTurnRunner: async (watch, ctx) => {
        if (watch.title.startsWith('Q03-Mid-A')) {
          const turnId = `q03-mid-a-${mode}`;
          ctx.onRuntimeTurnStarted?.({ sessionId: watch.originTopicId, turnId });
          nowMs = Date.parse('2026-12-29T00:00:01.000Z');
          svc.repository.recordUsageTurn({
            sessionId: watch.originTopicId, turnId, kind: 'watch',
            usage: { calls: 1, inputTokens: 77, outputTokens: 19, durationMs: 220 },
          }, new Date(nowMs));
          return {
            status: 'normal', matched: false, anomaly: false, summary: 'done',
            evidence: { sessionId: watch.originTopicId, turnId },
            usageTrackedByRuntime: true,
          };
        }
        bStarts += 1;
        return {
          status: 'normal', matched: false, anomaly: false, summary: 'b-done',
          evidence: { sessionId: watch.originTopicId, turnId: `q03-mid-b-${mode}` },
          usageTrackedByRuntime: true,
        };
      },
    });
    svc = buildSvc();
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ timezone: 'UTC', proactiveEnabled: true, proactiveDailyCap: 1 });
    const wA = svc.createWatch({
      kind: 'periodic', title: `Q03-Mid-A-${mode}`, prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', idempotencyKey: `q03-mid-a-${mode}`,
    }).watch;
    const bDue = '2026-12-29T00:00:00.000Z';
    const wB = svc.createWatch({
      kind: 'periodic', title: `Q03-Mid-B-${mode}`, prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'once', runAt: bDue }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', enabled: false, idempotencyKey: `q03-mid-b-${mode}`,
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs - 1000).toISOString(), wA.id);
    store.run('UPDATE assistant_watches SET enabled=1, next_due_at=? WHERE id=?', bDue, wB.id);
    store.run(`
      CREATE TRIGGER fail_q03_bind BEFORE UPDATE OF runtime_turn_id ON assistant_watch_occurrences
      WHEN OLD.runtime_turn_id IS NULL AND NEW.runtime_turn_id IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'q03_bind_blocked');
      END;
    `);
    await assert.rejects(() => svc.tickWatches(), /q03_bind_blocked/);
    svc.deleteWatch(wA.id);
    if (mode === 'unblock_close_restart') {
      store.run('DROP TRIGGER fail_q03_bind');
    }
    await svc.close();
    store.close();
    store = new Store(home);
    if (mode === 'restart_while_broken') {
      store.run('DROP TRIGGER fail_q03_bind');
    }
    svc = buildSvc();
    await svc.tickWatches();
    assert.equal(store.all("SELECT * FROM assistant_usage_turns WHERE turn_id LIKE 'watch:%'").length, 0, `${mode}：重启后严禁生成 0-token 假账`);
    assert.equal(store.get('SELECT usage_day FROM assistant_usage_turns WHERE turn_id=?', `q03-mid-a-${mode}`).usage_day, '2026-12-28');
    assert.equal(bStarts, 1, `${mode}：重启对账后次日 B 必须正常执行一次`);
  }
});

test('Q04：被中间版本 cd3ff56 误标为 explicit 的旧自动键可密码学自愈复用唯一任务；跨项目同名旧任务独立确认', async t => {
  const { AssistantToolController } = await import('../src/runtime/assistant-tools.ts');
  const { computeProjectTaskAutoDigest } = await import('../src/storage/personal-assistant-repository.ts');

  const home = makeTempDir();
  let store = new Store(home);
  const wsA = store.createWorkspace({ name: 'Q04RepoA', kind: 'coding', rootPath: makeTempDir() });
  const wsB = store.createWorkspace({ name: 'Q04RepoB', kind: 'coding', rootPath: makeTempDir() });
  let svc = new PersonalAssistantService({ store });
  let tools = new AssistantToolController(() => svc);
  const topic = svc.ensureHomeTopic();

  const reopen = async () => {
    await svc.close();
    store.close();
    store = new Store(home);
    svc = new PersonalAssistantService({ store });
    tools = new AssistantToolController(() => svc);
  };
  t.after(async () => {
    await svc?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(wsA.rootPath);
    removeTempDir(wsB.rootPath);
  });

  // 1) 中间版 cd3ff56 将等价旧自动键卡 2 误写为 _idempotencyKeySource='explicit' -> 直接确认与升级后再重放均只建唯一任务。
  for (const mode of ['direct_after_polluted', 'replay_after_polluted']) {
    const turnId = `q04-poll-${mode}`;
    const title = `Q04 污染旧卡-${mode}`;
    const dOmit = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: title,
      harnessId: null, providerId: null, modelId: null, modelSource: null, reasoning: null,
    });
    const dEmpty = computeProjectTaskAutoDigest({
      topicId: topic.sessionId, workspaceId: wsA.id, title, description: title,
      harnessId: null, providerId: null, modelId: '', modelSource: null, reasoning: null,
    });
    svc.updateProfile({ authorizedWorkspaceIds: [wsB.id], permissionCap: 'standard' });
    const c1 = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '目标项目未获授权，请先核对授权范围',
      payload: { description: title }, idempotencyKey: `proj:${turnId}:confirm:${dOmit}`,
    }).draft;
    const c2 = svc.createDraft({
      topicId: topic.sessionId, workspaceId: null, draftKind: 'project_task',
      title, summary: '目标项目未获授权，请先核对授权范围',
      payload: { description: title, modelId: '' }, idempotencyKey: `proj:${turnId}:confirm:${dEmpty}`,
    }).draft;
    // 模拟 cd3ff56 重放写入的假 explicit 标记。
    const pollutedPayload = { ...c2.payload, _idempotencyKeySource: 'explicit' };
    store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?', JSON.stringify(pollutedPayload), c2.id);
    await reopen();

    if (mode === 'replay_after_polluted') {
      const retry = tools.requestProjectTask(
        { sessionId: topic.sessionId, turnId },
        { workspaceId: wsA.id, title, description: title, modelId: '', idempotencyKey: c2.idempotencyKey },
      );
      assert.equal(retry.duplicate, true);
      const healed = JSON.parse(store.get('SELECT payload_json FROM assistant_action_drafts WHERE id=?', c2.id).payload_json);
      assert.equal(healed._idempotencyKeySource, 'auto', '密码学命中的假 explicit 应自愈恢复为 auto');
    }
    const r1 = svc.confirmDraft(c1.id, { expectedRevision: c1.revision, workspaceId: wsB.id });
    const r2 = svc.confirmDraft(c2.id, { expectedRevision: c2.revision, workspaceId: wsB.id });
    assert.equal(r2.duplicate, true, `${mode}：污染旧卡必须复用唯一任务`);
    assert.equal(r2.taskId, r1.taskId);
    assert.equal(store.get('SELECT count(*) AS cnt FROM project_tasks WHERE title=?', title).cnt, 1);
  }

  // 2) 跨项目同名旧任务：给 A 创建旧版显式键 proj:build:req:0123456789abcdef01234567，
  //    另一轮给 B 用 turnId='build' 自动键启动完全同名同正文同引擎任务 -> 直接确认 A 成功且独立。
  {
    const title = 'Q04 跨项目同名任务';
    const explicitKeyA = 'proj:build:req:0123456789abcdef01234567';
    svc.updateProfile({ authorizedWorkspaceIds: [], permissionCap: 'standard' });
    const cardA = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId: 'q04-a' },
      { workspaceId: wsA.id, title, description: title, idempotencyKey: explicitKeyA },
    );
    const stripSource = (id) => {
      const row = store.get('SELECT payload_json FROM assistant_action_drafts WHERE id=?', id);
      const parsed = JSON.parse(row.payload_json);
      delete parsed._idempotencyKeySource;
      store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?', JSON.stringify(parsed), id);
    };
    stripSource(cardA.draft.id);

    svc.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id], permissionCap: 'standard' });
    const startedB = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId: 'build' },
      { workspaceId: wsB.id, title, description: title },
    );
    assert.equal(startedB.status, 'started');
    stripSource(startedB.draft.id);

    await reopen();
    const confirmedA = svc.confirmDraft(cardA.draft.id, { expectedRevision: cardA.draft.revision, workspaceId: wsA.id });
    assert.ok(confirmedA.taskId, '跨项目同名旧任务不得互相阻断直接确认');
    assert.notEqual(confirmedA.taskId, startedB.taskId);
  }
});

test('默认名称统一与旧库安全迁移：全新默认「我的 Bot」、旧默认安全迁移不丢数据、绝不覆盖用户改名', () => {
  // 场景 1：全新隔离库首次启动默认名称为「我的 Bot」。
  {
    const home = makeTempDir();
    try {
      const store = new Store(home);
      const svc = new PersonalAssistantService({ store });
      try {
        assert.equal(svc.getProfile().name, '我的 Bot');
        assert.equal(svc.getProfile().revision, 1);
      } finally {
        svc.dispose();
        store.close();
      }
    } finally {
      removeTempDir(home);
    }
  }

  // 场景 2：旧系统默认记录（name='小一', revision=1, avatar='', 默认 style_prompt）升级后迁移为「我的 Bot」，数据零丢失。
  {
    const home = makeTempDir();
    try {
      const firstStore = new Store(home);
      const firstSvc = new PersonalAssistantService({ store: firstStore });
      const homeTopic = firstSvc.ensureHomeTopic();
      const mem = firstSvc.createMemory({ kind: 'rule', scope: 'personal', title: '保留规则', content: '升级不丢失' });
      const watch = firstSvc.createWatch({
        kind: 'periodic', title: '保留提醒', prompt: 'check',
        originTopicId: homeTopic.sessionId, rule: { scheduleType: 'daily', time: '09:00' },
        idempotencyKey: 'keep-watch-1',
      }).watch;
      const draft = firstSvc.createDraft({
        topicId: homeTopic.sessionId, draftKind: 'project_task', title: '保留草案', summary: 's',
        idempotencyKey: 'keep-draft-1',
      }).draft;
      // 模拟旧版数据库初始化状态与未执行迁移标记。
      firstStore.run(
        `UPDATE assistant_profile
         SET name='小一', revision=1, avatar='', style_prompt='自然、简洁、主动跟进重要事项'
         WHERE id='default'`,
      );
      firstStore.run("DELETE FROM app_settings WHERE key='assistant-default-name-v1'");
      firstSvc.dispose();
      firstStore.close();

      const upgraded = new Store(home);
      const upgradedSvc = new PersonalAssistantService({ store: upgraded });
      try {
        assert.equal(upgradedSvc.getProfile().name, '我的 Bot');
        assert.equal(upgradedSvc.getProfile().revision, 1);
        assert.ok(upgradedSvc.listMemories().some(item => item.id === mem.id));
        assert.ok(upgradedSvc.listTopics().some(item => item.sessionId === homeTopic.sessionId));
        assert.ok(upgradedSvc.listWatches().some(item => item.id === watch.id));
        assert.ok(upgradedSvc.listDrafts().some(item => item.id === draft.id));
      } finally {
        upgradedSvc.dispose();
        upgraded.close();
      }
    } finally {
      removeTempDir(home);
    }
  }

  // 场景 3：用户自定义名称，或用户显式修改过记录（revision > 1），升级后一律保留不被覆盖。
  for (const caseItem of [
    { name: '研发助手', revision: 2 },
    { name: '小一', revision: 2 },
  ]) {
    const home = makeTempDir();
    try {
      const store = new Store(home);
      store.run(
        `UPDATE assistant_profile SET name=?, revision=? WHERE id='default'`,
        caseItem.name,
        caseItem.revision,
      );
      store.run("DELETE FROM app_settings WHERE key='assistant-default-name-v1'");
      store.close();

      const reopened = new Store(home);
      const svc = new PersonalAssistantService({ store: reopened });
      try {
        assert.equal(svc.getProfile().name, caseItem.name);
        assert.equal(svc.getProfile().revision, caseItem.revision);
      } finally {
        svc.dispose();
        reopened.close();
      }
    } finally {
      removeTempDir(home);
    }
  }
});

test('R01：会话删除与工作区批量删除采用 Commit-First 持久化清理队列（DB 失败零删除、锁冲突保留 ready/base 并支持重启续做）', async t => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = await import('node:fs');
  const { dirname, join } = await import('node:path');
  const { canonicalDirectory } = await import('../src/platform/paths.ts');
  const { DatabaseWriter } = await import('../src/storage/database-writer.ts');
  const { detectGitRepo, GitCheckpoints } = await import('../src/storage/git-checkpoints.ts');
  const { ensureRepoIdentity, GitWorktrees } = await import('../src/storage/git-worktrees.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const { PermissionGate } = await import('../src/runtime/permission-gate.ts');
  const { HarnessRegistry } = await import('../src/runtime/harnesses/registry.ts');
  const { NativeAdapter } = await import('../src/runtime/harnesses/native-adapter.ts');
  const { OrchestratorEngine } = await import('../src/runtime/orchestrator.ts');
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');
  const { MessageQueues } = await import('../src/runtime/message-queue.ts');
  const { ProjectControlService } = await import('../src/runtime/project-control.ts');

  const hasRef = (repoDir, ref) => {
    try {
      execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', ref], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  };

  for (const scope of ['session', 'workspace']) {
    for (const scenario of ['normal', 'preflight_blocked', 'branch_lock', 'base_lock', 'db_fail']) {
      const home = canonicalDirectory(makeTempDir());
      const repoDir = canonicalDirectory(makeTempDir());
      execFileSync('git', ['init', '-b', 'main', repoDir]);
      execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
      execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
      writeFileSync(join(repoDir, 'a.txt'), 'init\n', 'utf8');
      execFileSync('git', ['-C', repoDir, 'add', '.']);
      execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init']);
      const commit1 = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      ensureRepoIdentity(join(repoDir, '.git'));

      const store = new Store(home);
      const writer = new DatabaseWriter(home);
      const ws = store.createWorkspace({ name: `R01-${scope}-${scenario}`, kind: 'coding', rootPath: repoDir });
      const ac = new AbortController();
      const fakeNativeLoop = { isActive: () => false, run: () => {}, close: async () => {}, forget: () => {} };
      const nativeAdapter = new NativeAdapter(fakeNativeLoop, store, {
        select: () => ({ id: 'm1', provider: { id: 'p1', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', models: ['m1'] } }),
      });
      const registry = new HarnessRegistry([nativeAdapter], () => ({}));
      let pc;
      const publishStack = (type, data) => { if (pc) pc.observeEvent(type, data, { authoritative: true }); };
      const snapshots = new Snapshots(store, home);
      const checkpoints = new GitCheckpoints(store, home);
      const gate = new PermissionGate(store, () => {});
      const orchestrator = new OrchestratorEngine({
        store, registry, checkpoints, snapshots, gate, home, publish: publishStack,
        sessionActive: () => false,
        acquireWorkspaceLock: async () => () => {},
      });
      const router = new SessionRouter({
        store, writer, native: nativeAdapter, registry, checkpoints, snapshots, gate, orchestrator, publish: publishStack,
      });
      let forceBusy = false;
      let busySessionId = '';
      const queues = new MessageQueues({
        store, agent: router, publish: publishStack, hasPending: () => false, acceptsInstruction: () => false,
        isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
        checkAvailable: () => {}, startWorkflow: async () => {}, startDag: async () => {},
        editDagPrompt: () => {}, cancelQueuedDag: () => {},
        cancelQueuedExecutionRun: (runId, reason) => pc?.cancelQueuedExecutionRun(runId, reason),
      });
      const assistant = new PersonalAssistantService({ store, signal: ac.signal });
      pc = new ProjectControlService({
        home, store, writer, agent: router, queues, registry, assistant, publish: publishStack,
        isBusy: id => (forceBusy && id === busySessionId) || router.isActive(id),
        signal: ac.signal,
      });
      const wt = new GitWorktrees(home);
      t.after(async () => {
        pc.dispose();
        await assistant.close();
        await router.close();
        await writer.close();
        try { store.close(); } catch { /* 已关闭 */ }
        removeTempDir(home);
        removeTempDir(repoDir);
      });

      const sess = store.createSession({ workspaceId: ws.id, title: `R01-${scope}-${scenario}`, harnessId: 'creaone-native', permissionMode: 'standard' });
      const taskId = `r01${scope[0]}${scenario.slice(0, 4)}-task`;
      const worker = await wt.createWorktree(detectGitRepo(repoDir), sess.id, taskId, home);
      writeFileSync(join(worker.worktreePath, 'result.txt'), `keep-${scope}-${scenario}\n`, 'utf8');
      store.createAgentTask({
        id: taskId, sessionId: sess.id, parentTurnId: `${taskId}-pt`, masterHarness: 'creaone-native',
        workerHarness: 'creaone-native', role: 'backend', taskPrompt: 'p', mode: 'workspace_write', modelId: 'm1',
      });
      store.updateAgentTask(taskId, {
        status: 'completed',
        worktreePath: worker.worktreePath,
        worktreeBranch: worker.worktreeBranch,
        baseTree: worker.baseTree,
        worktreeRepoId: worker.worktreeRepoId,
        worktreeInstanceId: worker.worktreeInstanceId,
      });
      const files = await wt.diffWorktree(worker.worktreePath, worker.baseTree);
      assert.equal(files.length, 1);

      const readyRef = `refs/creaone/worktrees/${sess.id}/${taskId}/ready`;
      const baseRef = `refs/creaone/worktree-bases/${sess.id}/${taskId}`;
      const branchRef = `refs/heads/${worker.worktreeBranch}`;
      assert.equal(hasRef(repoDir, readyRef), true);
      assert.equal(hasRef(repoDir, baseRef), true);

      const rev = await wt.createDetachedWorktree(detectGitRepo(repoDir), sess.id, `r01rev-${scope[0]}${scenario.slice(0, 3)}`, commit1);
      const runId = `r01-run-${scope}-${scenario}`;
      const pTask = await pc.createTask({ workspaceId: ws.id, title: `R01 复验 ${scope}-${scenario}`, description: 'verify' });
      store.run(
        `INSERT INTO execution_runs(
          id, task_id, trigger, job_kind, idempotency_key, workspace_id, session_id,
          worktree_id, worktree_path, worktree_repo_id, worktree_instance_id, worktree_ephemeral,
          status, created_at, updated_at
        ) VALUES (?, ?, 'review', 'regression', ?, ?, ?, ?, ?, ?, ?, 1, 'succeeded', ?, ?)`,
        runId, pTask.id, runId, ws.id, sess.id, runId, rev.worktreePath, rev.worktreeRepoId, rev.worktreeInstanceId,
        new Date().toISOString(), new Date().toISOString(),
      );

      const removeFn = scope === 'session'
        ? () => store.deleteSession(sess.id)
        : () => store.deleteWorkspace(ws.id);
      const label = `${scope}/${scenario}`;

      if (scenario === 'preflight_blocked') {
        store.run("UPDATE project_tasks SET status='failed' WHERE id=?", pTask.id);
        busySessionId = sess.id;
        forceBusy = true;
        await pc.verifyTask(pTask.id, {
          requestId: `${runId}-q`, expectedRevision: pc.repository.task(pTask.id).revision,
          targetSha: commit1, assigneeKind: 'agent', assigneeId: 'creaone-native', linkedSessionId: sess.id, harnessId: 'creaone-native',
        });
        forceBusy = false;
        await assert.rejects(() => router.forget([sess.id], removeFn), err => err?.code === 40901);
        assert.equal(readFileSync(join(worker.worktreePath, 'result.txt'), 'utf8'), `keep-${scope}-${scenario}\n`, `${label}：成果文件保留`);
        assert.equal(hasRef(repoDir, readyRef), true, `${label}：readyRef 保留`);
        assert.equal(hasRef(repoDir, baseRef), true, `${label}：baseRef 保留`);
        assert.equal(store.listPendingWorktreeCleanups().length, 0, `${label}：预检拒绝不得写入清理队列`);
        assert.ok(store.get('SELECT id FROM sessions WHERE id=?', sess.id));
        continue;
      }

      if (scenario === 'db_fail') {
        const table = scope === 'session' ? 'sessions' : 'workspaces';
        store.run(`
          CREATE TRIGGER fail_r01_del BEFORE DELETE ON ${table}
          BEGIN
            SELECT RAISE(ABORT, 'r01_db_delete_failed');
          END;
        `);
        await assert.rejects(() => router.forget([sess.id], removeFn), /r01_db_delete_failed/);
        assert.ok(store.get('SELECT id FROM sessions WHERE id=?', sess.id), `${label}：会话记录保留`);
        assert.ok(store.get('SELECT id FROM agent_tasks WHERE id=?', taskId), `${label}：Worker 记录保留`);
        assert.equal(store.get('SELECT worktree_path FROM execution_runs WHERE id=?', runId).worktree_path, rev.worktreePath, `${label}：复验路径保留`);
        assert.equal(readFileSync(join(worker.worktreePath, 'result.txt'), 'utf8'), `keep-${scope}-${scenario}\n`, `${label}：成果文件完好`);
        assert.equal(hasRef(repoDir, readyRef), true, `${label}：readyRef 完好`);
        assert.equal(hasRef(repoDir, baseRef), true, `${label}：baseRef 完好`);
        assert.equal(hasRef(repoDir, branchRef), true, `${label}：任务分支完好`);
        assert.equal(store.listPendingWorktreeCleanups().length, 0, `${label}：事务回滚后清理队列必须为空`);
        store.run('DROP TRIGGER fail_r01_del');
        continue;
      }

      if (scenario === 'branch_lock' || scenario === 'base_lock') {
        const lockFile = scenario === 'branch_lock'
          ? join(repoDir, '.git', 'refs', 'heads', `${worker.worktreeBranch}.lock`)
          : join(repoDir, '.git', 'refs', 'creaone', 'worktree-bases', sess.id, `${taskId}.lock`);
        mkdirSync(dirname(lockFile), { recursive: true });
        writeFileSync(lockFile, 'locked\n', 'utf8');

        await router.forget([sess.id], removeFn);
        assert.equal(store.get('SELECT id FROM sessions WHERE id=?', sess.id), undefined, `${label}：DB 已提交删除`);
        assert.equal(hasRef(repoDir, readyRef), true, `${label}：锁冲突期间必须保留 readyRef 成果快照`);
        assert.equal(hasRef(repoDir, baseRef), true, `${label}：锁冲突期间必须保留 baseRef`);
        if (scenario === 'branch_lock') {
          assert.equal(hasRef(repoDir, branchRef), true, `${label}：分支锁冲突期间必须保留任务分支`);
        }
        const pending = store.listPendingWorktreeCleanups();
        assert.equal(pending.some(p => p.kind === 'worker_worktree' && p.attempts >= 1 && Boolean(p.lastError)), true, `${label}：必须持久化失败记录`);
        assert.equal(pending.some(p => p.kind === 'session_dir'), true, `${label}：仍有未完成工作树清理时必须保留 session_dir 记录`);

        // 解锁并模拟重启执行 recoverInterruptedTasks() 续做清净。
        rmSync(lockFile, { force: true });
        const restartedOrchestrator = new OrchestratorEngine({
          store, registry, checkpoints, snapshots, gate, home, publish: publishStack,
          sessionActive: () => false,
          acquireWorkspaceLock: async () => () => {},
        });
        restartedOrchestrator.setCheckpointCleaner((sid, rp, opts) => checkpoints.cleanupSessionRepo(sid, rp, opts));
        await restartedOrchestrator.recoverInterruptedTasks();
        assert.equal(hasRef(repoDir, readyRef), false, `${label}：续做后 readyRef 清理完毕`);
        assert.equal(hasRef(repoDir, baseRef), false, `${label}：续做后 baseRef 清理完毕`);
        assert.equal(hasRef(repoDir, branchRef), false, `${label}：续做后分支清理完毕`);
        assert.equal(store.listPendingWorktreeCleanups().length, 0, `${label}：续做后队列完全清空`);
        continue;
      }

      // normal
      await router.forget([sess.id], removeFn);
      assert.equal(store.get('SELECT id FROM sessions WHERE id=?', sess.id), undefined, `${label}：会话已删除`);
      assert.equal(existsSync(worker.worktreePath), false, `${label}：Worker 目录已删除`);
      assert.equal(existsSync(rev.worktreePath), false, `${label}：复验目录已删除`);
      assert.equal(hasRef(repoDir, readyRef), false, `${label}：readyRef 已删除`);
      assert.equal(hasRef(repoDir, baseRef), false, `${label}：baseRef 已删除`);
      assert.equal(hasRef(repoDir, branchRef), false, `${label}：分支已删除`);
      if (scope === 'session') {
        assert.equal(store.get('SELECT worktree_path FROM execution_runs WHERE id=?', runId).worktree_path, null, `${label}：复验路径已清空`);
      }
      assert.equal(store.listPendingWorktreeCleanups().length, 0, `${label}：队列为空`);
    }
  }
});

test('R02：两个不同项目均使用形似自动键的旧显式键时直接确认不误拒，缺快照冲突卡仍拦截', async t => {
  const { AssistantToolController } = await import('../src/runtime/assistant-tools.ts');

  const home = makeTempDir();
  let store = new Store(home);
  const wsA = store.createWorkspace({ name: 'R02RepoA', kind: 'coding', rootPath: makeTempDir() });
  const wsB = store.createWorkspace({ name: 'R02RepoB', kind: 'coding', rootPath: makeTempDir() });
  let svc = new PersonalAssistantService({ store });
  let tools = new AssistantToolController(() => svc);
  const topic = svc.ensureHomeTopic();

  const reopen = async () => {
    await svc.close();
    store.close();
    store = new Store(home);
    svc = new PersonalAssistantService({ store });
    tools = new AssistantToolController(() => svc);
  };
  const stripSource = (id) => {
    const row = store.get('SELECT payload_json FROM assistant_action_drafts WHERE id=?', id);
    const parsed = JSON.parse(row.payload_json);
    delete parsed._idempotencyKeySource;
    store.run('UPDATE assistant_action_drafts SET payload_json=? WHERE id=?', JSON.stringify(parsed), id);
  };

  t.after(async () => {
    await svc?.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(wsA.rootPath);
    removeTempDir(wsB.rootPath);
  });

  // 1) A 待确认旧显式键，B 直接启动旧显式键（两者均剥离 _idempotencyKeySource）-> 直接确认 A 成功且独立。
  {
    const title = 'R02 双旧显式键同名任务';
    svc.updateProfile({ authorizedWorkspaceIds: [], permissionCap: 'standard' });
    const cardA = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId: 'r02-a' },
      { workspaceId: wsA.id, title, description: title, idempotencyKey: 'proj:build:req:0123456789abcdef01234567' },
    );
    stripSource(cardA.draft.id);

    svc.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id], permissionCap: 'standard' });
    const startedB = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId: 'r02-b' },
      { workspaceId: wsB.id, title, description: title, idempotencyKey: 'proj:build:req:fedcba9876543210fedcba98' },
    );
    assert.equal(startedB.status, 'started');
    stripSource(startedB.draft.id);

    await reopen();
    const confirmedA = svc.confirmDraft(cardA.draft.id, { expectedRevision: cardA.draft.revision, workspaceId: wsA.id });
    assert.ok(confirmedA.taskId, '两个不同项目的合法旧显式键不得互相阻断直接确认');
    assert.notEqual(confirmedA.taskId, startedB.taskId);
  }

  // 2) 反例：B 指纹损坏/缺失快照 -> 判定 ambiguous，直接确认 A 必须仍返回 40901。
  {
    const title = 'R02 缺快照冲突卡';
    svc.updateProfile({ authorizedWorkspaceIds: [], permissionCap: 'standard' });
    const cardA = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId: 'r02-amb-a' },
      { workspaceId: wsA.id, title, description: title, idempotencyKey: 'proj:build2:req:0123456789abcdef01234567' },
    );
    stripSource(cardA.draft.id);

    svc.updateProfile({ authorizedWorkspaceIds: [wsA.id, wsB.id], permissionCap: 'standard' });
    const startedB = tools.requestProjectTask(
      { sessionId: topic.sessionId, turnId: 'r02-amb-b' },
      { workspaceId: wsB.id, title, description: title, idempotencyKey: 'proj:build2:req:fedcba9876543210fedcba98' },
    );
    assert.equal(startedB.status, 'started');
    stripSource(startedB.draft.id);
    store.run("UPDATE assistant_action_drafts SET request_fingerprint='v1:broken' WHERE id=?", startedB.draft.id);

    await reopen();
    assert.throws(
      () => svc.confirmDraft(cardA.draft.id, { expectedRevision: cardA.draft.revision, workspaceId: wsA.id }),
      err => err?.code === 40901,
      '存在模糊来源的同语义已确认记录时必须继续拦截',
    );
  }
});

test('Q02 补充：git worktree add 成功但写入单树标记失败时，完整回滚目录、登记、分支与基线引用', async t => {
  const { existsSync, readFileSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { canonicalDirectory } = await import('../src/platform/paths.ts');

  const home = canonicalDirectory(makeTempDir());
  const repoDir = canonicalDirectory(makeTempDir());
  const binDir = canonicalDirectory(makeTempDir());
  execFileSync('git', ['init', '-b', 'main', repoDir]);
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
  writeFileSync(join(repoDir, 'a.txt'), 'init\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init']);
  const realGit = resolveCliExecutable('git');
  assert.ok(realGit, '测试环境必须存在 git 可执行文件');
  t.after(() => {
    removeTempDir(home);
    removeTempDir(repoDir);
    removeTempDir(binDir);
  });

  const taskId = 'q02mark1-fail';
  const targetPath = join(home, 'worktrees', 'sess-q02m', taskId);
  const branch = `creaone/wt/${taskId.slice(0, 8)}`;
  const baseRef = `refs/creaone/worktree-bases/sess-q02m/${taskId}`;
  const flagFile = join(binDir, 'injected-marker-fail');
  const wrapperSource = `'use strict';
const { spawnSync } = require('node:child_process');
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { isAbsolute, join, resolve } = require('node:path');
const realGit = ${JSON.stringify(realGit)};
const targetPath = ${JSON.stringify(targetPath)};
const flagFile = ${JSON.stringify(flagFile)};
const args = process.argv.slice(2);
const matchIndex = args.findIndex((arg, idx) => arg === 'worktree' && args[idx + 1] === 'add' && args[idx + 2] === '--');
if (matchIndex !== -1 && !existsSync(flagFile)) {
  const res = spawnSync(realGit, args, { stdio: 'inherit' });
  const gitFile = join(targetPath, '.git');
  if (res.status === 0 && existsSync(gitFile)) {
    const match = /^gitdir:\\s*(.+)$/mu.exec(readFileSync(gitFile, 'utf8'));
    if (match) {
      const rawAdminDir = match[1].trim();
      const adminDir = isAbsolute(rawAdminDir) ? rawAdminDir : resolve(targetPath, rawAdminDir);
      mkdirSync(join(adminDir, 'creaone-worktree-id'), { recursive: true });
      writeFileSync(flagFile, 'injected:marker-dir', 'utf8');
    }
  }
  process.exit(res.status ?? 1);
}
const res = spawnSync(realGit, args, { stdio: 'inherit' });
process.exit(res.status ?? 1);
`;
  writeNodeCli(binDir, 'git', wrapperSource);

  const script = `
    import assert from 'node:assert/strict';
    import { GitWorktrees } from './src/storage/git-worktrees.ts';
    const wt = new GitWorktrees(${JSON.stringify(home)});
    let err;
    try {
      await wt.createWorktree(${JSON.stringify(repoDir)}, 'sess-q02m', ${JSON.stringify(taskId)}, ${JSON.stringify(home)});
    } catch (e) {
      err = e;
    }
    assert.ok(err, '写标记失败时 createWorktree 必须抛错');
    process.stdout.write(JSON.stringify({ code: err?.code ?? null, message: String(err?.message ?? err) }));
  `;
  const { fileURLToPath } = await import('node:url');
  const repoCwd = fileURLToPath(new URL('..', import.meta.url));
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: repoCwd,
    env: withPrependedPath(process.env, binDir),
    encoding: 'utf8',
  });
  const errInfo = JSON.parse(stdout);

  assert.equal(existsSync(flagFile), true, `必须命中 worktree add 成功后注入标记目录故障点（实际错误：${errInfo.message}）`);
  assert.equal(readFileSync(flagFile, 'utf8'), 'injected:marker-dir', '必须真实完成标记目录故障注入');
  assert.ok(['EISDIR', 'EPERM', 'EACCES'].includes(errInfo.code), `应为写身份标记遇到同名目录触发的真实失败，实际：${JSON.stringify(errInfo)}`);
  assert.equal(existsSync(targetPath), false, '刚建目录必须干净回滚移除');
  assert.equal(hasRegisteredWorktree(repoDir, targetPath), false, 'Git 工作树登记必须回滚移除');
  assert.equal(execFileSync('git', ['-C', repoDir, 'branch', '--list', branch], { encoding: 'utf8' }).trim(), '', '本次创建分支必须回滚');
  assert.throws(() => execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', baseRef], { stdio: 'ignore' }), '本次创建 baseRef 必须回滚');
});

test('Q03 补充：改名 A 重启对账、主表与独立证据表双写失败拒改 40901、重启后真实用量迟到按轮次去重归回领取日', async t => {
  // 1) 改名 A + 解除故障后立即 close() 再重启 -> A 豁免、B 执行恰好一次、独立证据清空。
  {
    const home = makeTempDir();
    let store = new Store(home);
    const nowMs = Date.parse('2026-12-29T10:00:00.000Z');
    let bStarts = 0;
    let svc;
    const buildSvc = () => new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      fullTurnRunner: async (watch, ctx) => {
        if (watch.title.startsWith('Q03R-A')) {
          ctx.onRuntimeTurnStarted?.({ sessionId: watch.originTopicId, turnId: 'q03r-pre' });
          return {
            status: 'failed', matched: false, anomaly: false,
            error: '未找到可执行程序', summary: '启动前失败',
            evidence: { sessionId: watch.originTopicId, turnId: 'q03r-pre' },
            usageTrackedByRuntime: true, noModelExecution: true, prestartFailed: true,
          };
        }
        bStarts += 1;
        return {
          status: 'normal', matched: false, anomaly: false, summary: 'b-ok',
          evidence: { sessionId: watch.originTopicId, turnId: 'q03r-b' },
          usageTrackedByRuntime: true,
        };
      },
    });
    svc = buildSvc();
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ proactiveEnabled: true, proactiveDailyCap: 1 });
    const wA = svc.createWatch({
      kind: 'periodic', title: 'Q03R-A', prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', idempotencyKey: 'q03r-a',
    }).watch;
    const onceDue = new Date(nowMs).toISOString();
    const wB = svc.createWatch({
      kind: 'periodic', title: 'Q03R-B', prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'once', runAt: onceDue }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', enabled: false, idempotencyKey: 'q03r-b',
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs - 1000).toISOString(), wA.id);
    store.run('UPDATE assistant_watches SET enabled=1, next_due_at=? WHERE id=?', onceDue, wB.id);
    store.run(`
      CREATE TRIGGER fail_q03r_eval BEFORE UPDATE OF phase ON assistant_watch_occurrences
      WHEN OLD.phase = 'claimed' AND NEW.phase = 'evaluated' AND OLD.runtime_turn_id IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'q03r_eval_blocked');
      END;
    `);
    await assert.rejects(() => svc.tickWatches(), /q03r_eval_blocked/);
    svc.updateWatch(wA.id, { title: 'Q03R-A-renamed' });
    assert.equal(store.all('SELECT * FROM assistant_watch_recovery_evidence WHERE watch_id=?', wA.id).length, 1);

    // 2) 主表 + 独立恢复证据表同时写失败 -> updateWatch / deleteWatch 必须明确抛 40901 拒绝丢证据。
    store.run(`
      CREATE TRIGGER fail_q03r_ev_upd BEFORE UPDATE ON assistant_watch_recovery_evidence
      BEGIN
        SELECT RAISE(ABORT, 'q03r_ev_blocked');
      END;
    `);
    assert.throws(() => svc.updateWatch(wA.id, { title: 'Q03R-A-dual-fail' }), err => err?.code === 40901);
    assert.throws(() => svc.deleteWatch(wA.id), err => err?.code === 40901);

    // 解除全部写故障后立即关闭并重启。
    store.run('DROP TRIGGER fail_q03r_ev_upd');
    store.run('DROP TRIGGER fail_q03r_eval');
    await svc.close();
    store.close();
    store = new Store(home);
    svc = buildSvc();
    await svc.tickWatches();
    assert.equal(store.get('SELECT usage_state FROM assistant_watch_occurrences WHERE watch_id=?', wA.id).usage_state, 'waived');
    assert.equal(bStarts, 1, '改名 A 并重启对账后 B 必须恰好执行一次');
    assert.equal(store.all('SELECT * FROM assistant_watch_recovery_evidence WHERE watch_id=?', wA.id).length, 0);
  }

  // 3) 跨午夜阻写 runtime_turn_id 后删除 A 并重启，再投递真实迟到用量 -> 按轮次去重且归回 2026-12-28，次日 B 执行一次。
  {
    const home = makeTempDir();
    let store = new Store(home);
    let nowMs = Date.parse('2026-12-28T23:59:59.000Z');
    let bStarts = 0;
    let svc;
    const buildSvc = () => new PersonalAssistantService({
      store,
      now: () => new Date(nowMs),
      fullTurnRunner: async (watch, ctx) => {
        if (watch.title.startsWith('Q03L-A')) {
          ctx.onRuntimeTurnStarted?.({ sessionId: watch.originTopicId, turnId: 'q03l-late-turn' });
          nowMs = Date.parse('2026-12-29T00:00:01.000Z');
          return {
            status: 'normal', matched: false, anomaly: false, summary: 'done-late',
            evidence: { sessionId: watch.originTopicId, turnId: 'q03l-late-turn' },
            usageTrackedByRuntime: true,
          };
        }
        bStarts += 1;
        return {
          status: 'normal', matched: false, anomaly: false, summary: 'b-done',
          evidence: { sessionId: watch.originTopicId, turnId: 'q03l-b' },
          usageTrackedByRuntime: true,
        };
      },
    });
    svc = buildSvc();
    t.after(async () => {
      await svc?.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
    });
    const topic = svc.ensureHomeTopic();
    svc.updateProfile({ timezone: 'UTC', proactiveEnabled: true, proactiveDailyCap: 1 });
    const wA = svc.createWatch({
      kind: 'periodic', title: 'Q03L-A', prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'interval', everyMinutes: 10 }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', idempotencyKey: 'q03l-a',
    }).watch;
    const bDue = '2026-12-29T00:00:00.000Z';
    const wB = svc.createWatch({
      kind: 'periodic', title: 'Q03L-B', prompt: 'p', originTopicId: topic.sessionId,
      rule: { scheduleType: 'once', runAt: bDue }, checkMode: 'full_turn', notifyPolicy: 'on_anomaly', enabled: false, idempotencyKey: 'q03l-b',
    }).watch;
    store.run('UPDATE assistant_watches SET next_due_at=? WHERE id=?', new Date(nowMs - 1000).toISOString(), wA.id);
    store.run('UPDATE assistant_watches SET enabled=1, next_due_at=? WHERE id=?', bDue, wB.id);
    store.run(`
      CREATE TRIGGER fail_q03l_bind BEFORE UPDATE OF runtime_turn_id ON assistant_watch_occurrences
      WHEN OLD.runtime_turn_id IS NULL AND NEW.runtime_turn_id IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'q03l_bind_blocked');
      END;
    `);
    await assert.rejects(() => svc.tickWatches(), /q03l_bind_blocked/);
    svc.deleteWatch(wA.id);
    store.run('DROP TRIGGER fail_q03l_bind');
    await svc.close();
    store.close();
    store = new Store(home);
    svc = buildSvc();
    await svc.tickWatches();
    // 重启后模拟适配器真实用量迟到（经 observeTaskUsage 入口），重复投递两次验证按轮次去重且归回领取日 2026-12-28。
    const latePayload = { calls: 1, inputTokens: 88, outputTokens: 22, durationMs: 180 };
    const ev1 = svc.observeTaskUsage({ sessionId: topic.sessionId, turnId: 'q03l-late-turn', usage: latePayload });
    const ev2 = svc.observeTaskUsage({ sessionId: topic.sessionId, turnId: 'q03l-late-turn', usage: latePayload });
    assert.equal(ev1.recorded, true, '重启后迟到真实用量必须被记录');
    assert.equal(ev2.recorded, true, '重复投递按轮次去重幂等处理');
    const rows = store.all('SELECT usage_day FROM assistant_usage_turns WHERE turn_id=?', 'q03l-late-turn');
    assert.equal(rows.length, 1, '重启后迟到用量必须按真实轮次去重');
    assert.equal(rows[0].usage_day, '2026-12-28', '重启后迟到用量必须归回领取日 2026-12-28');
    assert.equal(store.all("SELECT * FROM assistant_usage_turns WHERE turn_id LIKE 'watch:%'").length, 0, '严禁生成 0-token watch: 假账');
    assert.equal(bStarts, 1, '次日 B 必须正常执行一次');
  }
});

test('S01：检查点恢复清理区分仓库离线、替换仓库保护与原仓库回归续做', async t => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync, renameSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { canonicalDirectory } = await import('../src/platform/paths.ts');
  const { DatabaseWriter } = await import('../src/storage/database-writer.ts');
  const { detectGitRepo, ensureRepoIdentity, GitCheckpoints } = await import('../src/storage/git-checkpoints.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const { PermissionGate } = await import('../src/runtime/permission-gate.ts');
  const { HarnessRegistry } = await import('../src/runtime/harnesses/registry.ts');
  const { NativeAdapter } = await import('../src/runtime/harnesses/native-adapter.ts');
  const { OrchestratorEngine } = await import('../src/runtime/orchestrator.ts');
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');

  const home = canonicalDirectory(makeTempDir());
  const parent = canonicalDirectory(makeTempDir());
  const repoDir = join(parent, 'repo');
  const backupDir = join(parent, 'repo-offline');
  execFileSync('git', ['init', '-b', 'main', repoDir]);
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
  writeFileSync(join(repoDir, 'a.txt'), 'init\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', '.']);
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init']);
  const initSha = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const origRepoId = ensureRepoIdentity(join(repoDir, '.git'));
  assert.ok(origRepoId);

  const store = new Store(home);
  const writer = new DatabaseWriter(home);
  const ws = store.createWorkspace({ name: 'S01Repo', kind: 'coding', rootPath: repoDir });
  const sess = store.createSession({ workspaceId: ws.id, title: 'S01-session', harnessId: 'creaone-native', permissionMode: 'standard' });

  const fakeNativeLoop = { isActive: () => false, run: () => {}, close: async () => {}, forget: () => {} };
  const nativeAdapter = new NativeAdapter(fakeNativeLoop, store, {
    select: () => ({ id: 'm1', provider: { id: 'p1', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', models: ['m1'] } }),
  });
  const registry = new HarnessRegistry([nativeAdapter], () => ({}));
  const snapshots = new Snapshots(store, home);
  const checkpoints = new GitCheckpoints(store, home);
  const gate = new PermissionGate(store, () => {});
  const orchestrator = new OrchestratorEngine({
    store, registry, checkpoints, snapshots, gate, home, publish: () => {},
    sessionActive: () => false,
    acquireWorkspaceLock: async () => () => {},
  });
  const router = new SessionRouter({
    store, writer, native: nativeAdapter, registry, checkpoints, snapshots, gate, orchestrator, publish: () => {},
  });
  t.after(async () => {
    await router.close();
    await writer.close();
    try { store.close(); } catch { /* 已关闭 */ }
    removeTempDir(home);
    removeTempDir(parent);
  });

  // 1) 真实生成 before/after 检查点引用。
  const repo = detectGitRepo(repoDir);
  assert.ok(repo);
  const before = await checkpoints.captureBefore(sess.id, 'savedturn', 'creaone-native', repo);
  writeFileSync(join(repoDir, 'a.txt'), 'after\n', 'utf8');
  await checkpoints.captureAfter(before, repo);
  const listCheckpointRefs = (dir) => execFileSync(
    'git', ['-C', dir, 'for-each-ref', '--format=%(refname)', `refs/creaone/checkpoints/${sess.id}/`],
    { encoding: 'utf8' },
  ).trim().split(/\r?\n/u).filter(Boolean);
  const beforeRefs = listCheckpointRefs(repoDir);
  assert.equal(beforeRefs.length, 2, '应生成 before/after 两条检查点引用');

  // 2) 通过 SessionRouter.forget 提交删除，但模拟首次物理清理前进程中断。
  const origDrain = orchestrator.drainPendingWorktreeCleanups.bind(orchestrator);
  orchestrator.drainPendingWorktreeCleanups = async () => ({ completed: 0, failed: 0 });
  await router.forget([sess.id], () => store.deleteSession(sess.id));
  orchestrator.drainPendingWorktreeCleanups = origDrain;
  assert.equal(store.get('SELECT id FROM sessions WHERE id=?', sess.id), undefined);
  const queued = store.listPendingWorktreeCleanups().filter(item => item.kind === 'checkpoints');
  assert.equal(queued.length, 1);
  assert.equal(queued[0].expectedRepoId, origRepoId, '入队时必须固化原仓库私有身份标记');

  // 3) 仓库离线场景：移走原仓库后连续恢复两次，清理记录必须保留且尝试次数递增。
  renameSync(repoDir, backupDir);
  const buildRestarted = () => {
    const restarted = new OrchestratorEngine({
      store, registry, checkpoints, snapshots, gate, home, publish: () => {},
      sessionActive: () => false,
      acquireWorkspaceLock: async () => () => {},
    });
    restarted.setCheckpointCleaner((sid, rp, opts) => checkpoints.cleanupSessionRepo(sid, rp, opts));
    return restarted;
  };
  await buildRestarted().recoverInterruptedTasks();
  await buildRestarted().recoverInterruptedTasks();
  const afterOffline = store.listPendingWorktreeCleanups().filter(item => item.kind === 'checkpoints');
  assert.equal(afterOffline.length, 1, '仓库离线时严禁误删 checkpoints 清理记录');
  assert.equal(afterOffline[0].attempts, 2, '连续两次恢复均应保留并累加尝试次数');
  assert.ok(afterOffline[0].lastError);

  // 4) 替换仓库保护：在原路径放置带不同 creaone-repo-id 且含同名检查点探针引用的克隆/独立仓库。
  execFileSync('git', ['clone', backupDir, repoDir]);
  const replacedRepoId = ensureRepoIdentity(join(repoDir, '.git'));
  assert.notEqual(replacedRepoId, origRepoId);
  const probeRef = `refs/creaone/checkpoints/${sess.id}/savedturn/before`;
  execFileSync('git', ['-C', repoDir, 'update-ref', probeRef, initSha]);
  await buildRestarted().recoverInterruptedTasks();
  assert.deepEqual(listCheckpointRefs(repoDir), [probeRef], '原路径被替换仓库占用时严禁改动替换仓库检查点引用');
  const afterReplaced = store.listPendingWorktreeCleanups().filter(item => item.kind === 'checkpoints');
  assert.equal(afterReplaced.length, 1, '身份不匹配时必须继续保留清理记录');

  // 5) 原仓库回归：移回原仓库并执行恢复，原仓库检查点引用彻底清理完毕且队列归零。
  removeTempDir(repoDir);
  renameSync(backupDir, repoDir);
  assert.equal(existsSync(repoDir), true);
  await buildRestarted().recoverInterruptedTasks();
  assert.deepEqual(listCheckpointRefs(repoDir), [], '原仓库回归后检查点引用必须清理干净');
  assert.equal(store.listPendingWorktreeCleanups().length, 0, '全部恢复完成后清理队列必须清空');
});

test('S02：原仓库离线或身份未知时删会话保留检查点清理边界，严禁误标完成或误绑替换仓库', async t => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync, renameSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { canonicalDirectory } = await import('../src/platform/paths.ts');
  const { DatabaseWriter } = await import('../src/storage/database-writer.ts');
  const { detectGitRepo, ensureRepoIdentity, GitCheckpoints } = await import('../src/storage/git-checkpoints.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const { PermissionGate } = await import('../src/runtime/permission-gate.ts');
  const { HarnessRegistry } = await import('../src/runtime/harnesses/registry.ts');
  const { NativeAdapter } = await import('../src/runtime/harnesses/native-adapter.ts');
  const { OrchestratorEngine } = await import('../src/runtime/orchestrator.ts');
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');

  const initRepo = (dir) => {
    execFileSync('git', ['init', '-b', 'main', dir]);
    execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test']);
    writeFileSync(join(dir, 'a.txt'), 'init\n', 'utf8');
    execFileSync('git', ['-C', dir, 'add', '.']);
    execFileSync('git', ['-C', dir, 'commit', '-m', 'init']);
    return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  };
  const listCheckpointRefs = (dir, sessionId) => execFileSync(
    'git', ['-C', dir, 'for-each-ref', '--format=%(refname)', `refs/creaone/checkpoints/${sessionId}/`],
    { encoding: 'utf8' },
  ).trim().split(/\r?\n/u).filter(Boolean);

  const setup = async (tag) => {
    const home = canonicalDirectory(makeTempDir());
    const parent = canonicalDirectory(makeTempDir());
    const repoDir = join(parent, `${tag}-repo`);
    const backupDir = join(parent, `${tag}-offline`);
    const initSha = initRepo(repoDir);
    const origRepoId = ensureRepoIdentity(join(repoDir, '.git'));
    assert.ok(origRepoId);

    const store = new Store(home);
    const writer = new DatabaseWriter(home);
    const ws = store.createWorkspace({ name: `S02-${tag}`, kind: 'coding', rootPath: repoDir });
    const sess = store.createSession({ workspaceId: ws.id, title: `S02-${tag}`, harnessId: 'creaone-native', permissionMode: 'standard' });
    const fakeNativeLoop = { isActive: () => false, run: () => {}, close: async () => {}, forget: () => {} };
    const nativeAdapter = new NativeAdapter(fakeNativeLoop, store, {
      select: () => ({ id: 'm1', provider: { id: 'p1', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1:1', models: ['m1'] } }),
    });
    const registry = new HarnessRegistry([nativeAdapter], () => ({}));
    const snapshots = new Snapshots(store, home);
    const checkpoints = new GitCheckpoints(store, home);
    const gate = new PermissionGate(store, () => {});
    const orchestrator = new OrchestratorEngine({
      store, registry, checkpoints, snapshots, gate, home, publish: () => {},
      sessionActive: () => false,
      acquireWorkspaceLock: async () => () => {},
    });
    const router = new SessionRouter({
      store, writer, native: nativeAdapter, registry, checkpoints, snapshots, gate, orchestrator, publish: () => {},
    });
    const buildRestarted = () => {
      const restarted = new OrchestratorEngine({
        store, registry, checkpoints, snapshots, gate, home, publish: () => {},
        sessionActive: () => false,
        acquireWorkspaceLock: async () => () => {},
      });
      restarted.setCheckpointCleaner((sid, rp, opts) => checkpoints.cleanupSessionRepo(sid, rp, opts));
      return restarted;
    };
    const cleanup = async () => {
      await router.close();
      await writer.close();
      try { store.close(); } catch { /* 已关闭 */ }
      removeTempDir(home);
      removeTempDir(parent);
    };
    const repo = detectGitRepo(repoDir);
    assert.ok(repo);
    const before = await checkpoints.captureBefore(sess.id, 'savedturn', 'creaone-native', repo);
    writeFileSync(join(repoDir, 'a.txt'), 'after\n', 'utf8');
    await checkpoints.captureAfter(before, repo);
    assert.equal(listCheckpointRefs(repoDir, sess.id).length, 2);
    return { repoDir, backupDir, initSha, origRepoId, store, sess, checkpoints, router, buildRestarted, cleanup };
  };

  // 场景 1：新检查点固化 git_checkpoints.repo_id，原仓库已离线后删会话仍能保护替换仓库并在回归后清理。
  {
    const ctx = await setup('persisted-id');
    t.after(ctx.cleanup);
    const saved = ctx.store.checkpointRecords(ctx.sess.id);
    assert.equal(saved[0].repoId, ctx.origRepoId, '创建检查点时必须持久化原仓库私有身份标记');

    renameSync(ctx.repoDir, ctx.backupDir);
    await ctx.router.forget([ctx.sess.id], () => ctx.store.deleteSession(ctx.sess.id));
    const queued = ctx.store.listPendingWorktreeCleanups().filter(item => item.kind === 'checkpoints');
    assert.equal(queued.length, 1);
    assert.equal(queued[0].expectedRepoId, ctx.origRepoId, '原仓库离线后删会话仍须从检查点记录读取精确 expectedRepoId');

    execFileSync('git', ['clone', ctx.backupDir, ctx.repoDir]);
    const replacedRepoId = ensureRepoIdentity(join(ctx.repoDir, '.git'));
    assert.notEqual(replacedRepoId, ctx.origRepoId);
    const probeRef = `refs/creaone/checkpoints/${ctx.sess.id}/savedturn/before`;
    execFileSync('git', ['-C', ctx.repoDir, 'update-ref', probeRef, ctx.initSha]);
    await ctx.buildRestarted().recoverInterruptedTasks();
    assert.deepEqual(listCheckpointRefs(ctx.repoDir, ctx.sess.id), [probeRef], '替换仓库中的同名检查点引用必须受到保护');
    assert.equal(ctx.store.listPendingWorktreeCleanups().filter(item => item.kind === 'checkpoints').length, 1);

    removeTempDir(ctx.repoDir);
    renameSync(ctx.backupDir, ctx.repoDir);
    assert.equal(existsSync(ctx.repoDir), true);
    await ctx.buildRestarted().recoverInterruptedTasks();
    assert.deepEqual(listCheckpointRefs(ctx.repoDir, ctx.sess.id), []);
    assert.equal(ctx.store.listPendingWorktreeCleanups().length, 0);
  }

  // 场景 2：存量旧检查点（repo_id 为 NULL）在原仓库离线后删会话，恢复时遇到无引用的替换仓库严禁误标完成。
  {
    const ctx = await setup('legacy-offline');
    t.after(ctx.cleanup);
    ctx.store.run('UPDATE git_checkpoints SET repo_id=NULL WHERE session_id=?', ctx.sess.id);

    renameSync(ctx.repoDir, ctx.backupDir);
    await ctx.router.forget([ctx.sess.id], () => ctx.store.deleteSession(ctx.sess.id));
    const queued = ctx.store.listPendingWorktreeCleanups().filter(item => item.kind === 'checkpoints');
    assert.equal(queued.length, 1);
    assert.equal(queued[0].expectedRepoId, null, '存量旧检查点在原仓库离线时 expectedRepoId 应保持为 null');

    initRepo(ctx.repoDir);
    ensureRepoIdentity(join(ctx.repoDir, '.git'));
    assert.deepEqual(listCheckpointRefs(ctx.repoDir, ctx.sess.id), []);
    const attemptsBefore = queued[0].attempts;
    await ctx.buildRestarted().recoverInterruptedTasks();
    const afterReplaced = ctx.store.listPendingWorktreeCleanups().filter(item => item.kind === 'checkpoints');
    assert.equal(afterReplaced.length, 1, '身份未知且无匹配引用时严禁误标完成并删除队列记录');
    assert.equal(afterReplaced[0].attempts, attemptsBefore + 1, '恢复尝试失败必须递增 attempts');

    removeTempDir(ctx.repoDir);
    renameSync(ctx.backupDir, ctx.repoDir);
    await ctx.buildRestarted().recoverInterruptedTasks();
    assert.deepEqual(listCheckpointRefs(ctx.repoDir, ctx.sess.id), []);
    assert.equal(ctx.store.listPendingWorktreeCleanups().length, 0);
  }

  // 场景 3：存量旧检查点（repo_id 为 NULL）在删会话前原路径已被替换仓库占位，绝不误绑替换仓库身份提前销账。
  {
    const ctx = await setup('legacy-replaced-before-forget');
    t.after(ctx.cleanup);
    ctx.store.run('UPDATE git_checkpoints SET repo_id=NULL WHERE session_id=?', ctx.sess.id);

    renameSync(ctx.repoDir, ctx.backupDir);
    initRepo(ctx.repoDir);
    ensureRepoIdentity(join(ctx.repoDir, '.git'));

    await ctx.router.forget([ctx.sess.id], () => ctx.store.deleteSession(ctx.sess.id));
    const queued = ctx.store.listPendingWorktreeCleanups().filter(item => item.kind === 'checkpoints');
    assert.equal(queued.length, 1, '原路径被替换仓库占位时严禁提前销账');
    assert.equal(queued[0].expectedRepoId, null, '未命中该会话检查点引用时绝不能把替换仓库身份误绑为 expectedRepoId');

    removeTempDir(ctx.repoDir);
    renameSync(ctx.backupDir, ctx.repoDir);
    await ctx.buildRestarted().recoverInterruptedTasks();
    assert.deepEqual(listCheckpointRefs(ctx.repoDir, ctx.sess.id), []);
    assert.equal(ctx.store.listPendingWorktreeCleanups().length, 0);
  }
});
