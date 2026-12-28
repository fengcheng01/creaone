import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Store } from '../src/storage/db.ts';
import { PersonalAssistantService } from '../src/runtime/personal-assistant-service.ts';
import { AssistantToolController } from '../src/runtime/assistant-tools.ts';
import { buildAssistantIdentityContext, buildAssistantMemoryContext } from '../src/runtime/memory-context.ts';
import { ProjectControlRepository } from '../src/storage/project-control-repository.ts';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'creaone-pa-v2-'));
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
    const profile = svc.getProfile();
    assert.equal(profile.id, 'default');
    assert.equal(profile.name, '小一');
    store.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('P1-1 持久化确认卡：单事务幂等闭环、双击不重复、过期/版本/撤销授权拦截', () => {
  const home = makeTempDir();
  try {
    const store = new Store(home);
    seedWorkspace(store, 'ws-a', 'CreaOne');
    seedWorkspace(store, 'ws-b', '文档库');
    const svc = new PersonalAssistantService({ store });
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

    // 重复 createDraft 返回同一条草案。
    const dupCreate = svc.createDraft({
      topicId: homeTopic.sessionId,
      draftKind: 'project_task',
      title: '排查超时用例',
      idempotencyKey: 'idem-task-001',
    });
    assert.equal(dupCreate.duplicate, true);
    assert.equal(dupCreate.draft.id, draft.id);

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

    store.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('P1-1 条件守望命中原子事务：同事务创建 execution_runs + outbox + 游标推进 + once_on_trigger 停用', () => {
  const home = makeTempDir();
  try {
    const store = new Store(home);
    seedWorkspace(store, 'ws-a', 'CreaOne');
    const svc = new PersonalAssistantService({ store });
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

    store.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('P1-2 多授权项目严格隔离、撤销全链路重检、预算门禁、工具免盲猜与底座双态切换', () => {
  const home = makeTempDir();
  try {
    const store = new Store(home);
    seedWorkspace(store, 'ws-a', 'CreaOne');
    seedWorkspace(store, 'ws-b', '文档库');
    const svc = new PersonalAssistantService({ store });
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
    assert.ok(idCtx.includes('小一'));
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

    store.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
