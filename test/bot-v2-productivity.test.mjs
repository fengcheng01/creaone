import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { MockLanguageModelV3 } from 'ai/test';
import { Store } from '../src/storage/db.ts';
import { ProjectControlRepository } from '../src/storage/project-control-repository.ts';
import { DatabaseWriter } from '../src/storage/database-writer.ts';
import { ProjectControlService } from '../src/runtime/project-control.ts';
import { BotProductivityController } from '../src/runtime/bot-productivity-tools.ts';
import { SessionHostTools } from '../src/runtime/session-host-tools.ts';
import { SessionRouter } from '../src/runtime/harnesses/session-router.ts';
import { buildBotIdentityContext, buildMemoryContext } from '../src/runtime/memory-context.ts';
import { botUsageDay, summarizeBotUsage } from '../src/runtime/bot-usage.ts';
import { draftScheduleFromText } from '../src/shared/schedule-natural-language.ts';
import {
  botMemoryPatchSchema,
  botProfilePatchSchema,
  nextScheduleDue,
} from '../src/shared/project-control.ts';

const textResponse = (text, input = 20, output = 10) => ({
  content: [{ type: 'text', text }],
  finishReason: { unified: 'stop' },
  usage: {
    inputTokens: { total: input, noCache: input, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: output, text: output, reasoning: 0 },
  },
  warnings: [],
});

function fakeRegistry() {
  const capabilities = {
    'creaone-native': { enforcedReadOnly: true },
    codex: { enforcedReadOnly: true },
  };
  return {
    has: id => id in capabilities,
    get: id => ({ id, capabilities: capabilities[id] }),
    cachedInfo: id => id in capabilities
      ? { id, available: true, capabilities: capabilities[id] } : undefined,
  };
}

function fakeModels(model) {
  const selection = {
    id: 'mock-model',
    provider: { id: 'mock-provider', name: 'Mock', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1' },
  };
  return { select: () => selection, connect: () => model };
}

function botRouter(store, native, budget) {
  const registry = {
    has: id => id === 'creaone-native',
    ids: () => ['creaone-native'],
    get: id => {
      if (id !== 'creaone-native') throw new Error('unknown harness');
      return native;
    },
    cachedInfo: id => id === 'creaone-native'
      ? { id, name: id, available: true, authenticated: true, defaultModel: 'mock-model', capabilities: native.capabilities }
      : undefined,
    modelContextWindow: () => ({ modelId: 'mock-model', tokens: 32_000 }),
  };
  return new SessionRouter({
    store, native, registry, botBudget: budget,
    checkpoints: { captureBefore: async () => undefined, captureAfter: async () => undefined, coversPath: () => false },
    snapshots: { trackCheckpoint: () => () => {}, settleCheckpoint: () => {}, watchExternal: () => ({ dispose() {} }) },
    gate: { pending: () => false, wait: async () => true },
    publish: () => {},
  });
}

function setup(t, options = {}) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-bot-v2-')));
  const store = new Store(home);
  const controller = new AbortController();
  t.after(() => {
    controller.abort();
    store.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const workspace = store.createWorkspace({ name: 'project', kind: 'coding', rootPath: home });
  const turns = [];
  const aborts = [];
  let active = false;
  let busy = false;
  let service;
  const queues = {
    get: sessionId => ({ sessionId, items: busy ? [{ kind: 'message' }] : [], revision: 1, paused: null }),
    add: () => ({ revision: 2, paused: null }),
  };
  service = new ProjectControlService({
    home,
    store,
    writer: options.writer,
    agent: {
      isActive: () => active,
      hasBackgroundTasks: () => false,
      abort: async (sessionId, turnId) => { active = false; aborts.push({ sessionId, turnId }); },
      start: (sessionId, message) => {
        const turnId = `turn-${turns.length + 1}`;
        turns.push({ sessionId, turnId, message });
        return { turnId, ready: Promise.resolve() };
      },
    },
    queues,
    registry: fakeRegistry(),
    models: options.models,
    publish: options.publish ?? (() => {}),
    isBusy: () => busy,
    signal: controller.signal,
  });
  return {
    home, store, workspace, service, turns, aborts,
    setActive: value => { active = value; },
    setBusy: value => { busy = value; },
  };
}

function appendScheduleResult(store, run, status, summary, evidenceRefs = []) {
  return store.append(run.sessionId, 'tool', 'bot_schedule_check_result', {
    sessionId: run.sessionId, turnId: run.turnId, status, summary, evidenceRefs,
    recordedAt: new Date().toISOString(),
  });
}

function appendUser(store, sessionId, content, turnId = `user-${crypto.randomUUID()}`) {
  return store.append(sessionId, 'user', 'user_message', {
    sessionId, turnId, content, attachedFiles: [], attachments: [],
  });
}

async function confirm(
  store, sessionId, preview, content = `确认执行 ${preview.confirmationId}`,
) {
  appendUser(store, sessionId, content);
}

async function waitFor(check, message, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(message);
}

async function pendingScheduleNotification(t) {
  const { home, store, service, workspace } = setup(t);
  const bot = await service.createBot({
    name: '快照通知 Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], permissionCap: 'read_only',
  });
  const origin = await service.openBotChat(bot.id);
  const schedule = await service.createSchedule(bot.id, {
    jobKind: 'general', enabled: true, prompt: '检查任务', timezone: 'Asia/Shanghai',
    deliveryMode: 'origin_chat', originSessionId: origin.id, notifyPolicy: 'on_anomaly',
    rule: { scheduleType: 'daily', time: '09:00' },
  });
  const run = await service.runScheduleNow(schedule.id, bot.id);
  appendScheduleResult(store, run, 'anomaly', '发现业务异常', ['job:42']);
  const originalAppend = store.append.bind(store);
  let failDelivery = true;
  store.append = (sessionId, role, type, payload, eventId, createdAt) => {
    if (failDelivery && type === 'bot_schedule_result') {
      failDelivery = false;
      throw new Error('模拟通知写入失败');
    }
    return originalAppend(sessionId, role, type, payload, eventId, createdAt);
  };
  service.observeEvent('turn_completed', {
    sessionId: run.sessionId, turnId: run.turnId, finishReason: 'stop',
  });
  const outbox = await waitFor(() => {
    const item = store.get(
      `SELECT id, attempts, state FROM execution_outbox
       WHERE run_id=? AND delivery_kind='schedule_notification'`, run.id,
    );
    return item?.attempts === 1 && item.state === 'pending' ? item : undefined;
  }, '投递失败后应保留待重试的持久化 Outbox');
  return { home, store, service, workspace, bot, origin, schedule, run, outbox };
}

test('旧 Bot 库迁移：类型与预算兼容，旧计划回填绑定空间且历史记录行为不退化', async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-bot-v2-migrate-')));
  const timestamp = new Date().toISOString();
  let store;
  t.after(() => {
    store?.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const legacy = new DatabaseSync(join(home, 'creaone.sqlite'));
  legacy.exec(`
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, root_path TEXT, last_opened_at TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO workspaces(id,name,kind,root_path,last_opened_at,sort_order)
      VALUES('legacy-ws','Legacy','coding','${home.replaceAll("'", "''")}','${timestamp}',-1);
    CREATE TABLE bot_profiles (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, avatar TEXT NOT NULL DEFAULT '', purpose TEXT NOT NULL DEFAULT '',
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      preferred_harness_id TEXT NOT NULL DEFAULT 'creaone-native', provider_id TEXT NOT NULL DEFAULT '',
      model_id TEXT NOT NULL DEFAULT '', model_source TEXT NOT NULL DEFAULT 'default',
      reasoning TEXT NOT NULL DEFAULT 'auto', skill_ids_json TEXT NOT NULL DEFAULT '[]',
      collaboration_mode TEXT NOT NULL DEFAULT 'auto', allowed_harnesses_json TEXT NOT NULL DEFAULT '[]',
      max_concurrency INTEGER NOT NULL DEFAULT 1, permission_cap TEXT NOT NULL DEFAULT 'read_only',
      auto_create_task_cards INTEGER NOT NULL DEFAULT 0, tool_policy_id TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL DEFAULT 1, archived_at TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    INSERT INTO bot_profiles(id,name,workspace_id,allowed_harnesses_json,created_at,updated_at)
      VALUES('legacy-bot','旧守护','legacy-ws','["creaone-native"]','${timestamp}','${timestamp}');
    CREATE TABLE bot_memories (
      id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, workspace_id TEXT NOT NULL, kind TEXT NOT NULL,
      title TEXT NOT NULL, content TEXT NOT NULL, verified INTEGER NOT NULL DEFAULT 0,
      source_session_id TEXT, source_turn_id TEXT, source_task_id TEXT, source_commit TEXT,
      enabled INTEGER NOT NULL DEFAULT 1, pinned INTEGER NOT NULL DEFAULT 0, obsolete INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    INSERT INTO bot_memories(id,bot_id,workspace_id,kind,title,content,created_at,updated_at)
      VALUES('legacy-memory','legacy-bot','legacy-ws','rule','旧规则','LEGACY-MEMORY','${timestamp}','${timestamp}');
    CREATE TABLE bot_schedules (
      id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, job_kind TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0,
      prompt TEXT NOT NULL, template TEXT NOT NULL DEFAULT '', target_ref TEXT NOT NULL DEFAULT '',
      fetch_before_run INTEGER NOT NULL DEFAULT 0, timezone TEXT NOT NULL,
      catch_up_policy TEXT NOT NULL DEFAULT 'latest', normalized_rule_json TEXT NOT NULL,
      next_due_at TEXT, last_successful_cursor TEXT, cursor_generation INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    INSERT INTO bot_schedules(id,bot_id,job_kind,enabled,prompt,timezone,normalized_rule_json,created_at,updated_at)
      VALUES('legacy-schedule','legacy-bot','weekly_report',0,'旧周报','Asia/Shanghai',
        '{"scheduleType":"daily","time":"09:00"}','${timestamp}','${timestamp}');
  `);
  legacy.close();

  store = new Store(home);
  const repository = new ProjectControlRepository(store);
  const migrated = repository.bot('legacy-bot');
  assert.equal(migrated.kind, 'project');
  assert.deepEqual(migrated.authorizedWorkspaceIds, []);
  assert.equal(migrated.timezone, 'UTC');
  assert.equal(migrated.dailyTokenBudget, undefined);
  assert.equal(migrated.dailyCostBudgetUsd, undefined);
  const migratedMemory = repository.botMemories(migrated.id, 'legacy-ws', true)[0];
  assert.equal(migratedMemory.archivedAt, null);
  assert.equal(migratedMemory.lastUsedAt, null);
  assert.match(buildMemoryContext(store, 'legacy-ws', migrated.id), /LEGACY-MEMORY/);
  const migratedSchedule = repository.schedule('legacy-schedule');
  assert.equal(migratedSchedule.workspaceId, 'legacy-ws', '旧计划必须回填 Bot 原有工作空间');
  assert.equal(migratedSchedule.deliveryMode, 'run_record');
  assert.equal(migratedSchedule.notifyPolicy, 'always');

  const secondWorkspace = store.createWorkspace({ name: 'project-2', kind: 'coding', rootPath: home });
  const workspace = store.workspace('legacy-ws');
  const controller = new AbortController();
  const service = new ProjectControlService({
    home, store,
    agent: {
      isActive: () => false, hasBackgroundTasks: () => false, abort: async () => {},
      start: () => ({ turnId: 'unused', ready: Promise.resolve() }),
    },
    queues: { get: () => ({ items: [], revision: 1, paused: null }), add: () => ({ revision: 2, paused: null }) },
    registry: fakeRegistry(), publish: () => {}, isBusy: () => false, signal: controller.signal,
  });
  t.after(() => controller.abort());

  const project = await service.createBot({
    name: '项目专家', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
  });
  assert.equal(project.kind, 'project');
  assert.deepEqual(project.authorizedWorkspaceIds, []);
  await assert.rejects(() => service.createBot({
    kind: 'project', name: '无空间专家', preferredHarnessId: 'creaone-native',
  }), /项目专家必须绑定工作空间/);

  const personal = await service.createBot({
    kind: 'personal', name: '个人助理', preferredHarnessId: 'creaone-native',
    authorizedWorkspaceIds: [workspace.id],
  });
  assert.equal(personal.workspaceId, 'personal');
  const personalHome = await service.openBotChat(personal.id);
  assert.equal(personalHome.workspaceId, 'personal');
  const projectChat = await service.newBotChat(personal.id, undefined, workspace.id);
  assert.equal(projectChat.workspaceId, workspace.id);
  await assert.rejects(() => service.newBotChat(personal.id, undefined, secondWorkspace.id),
    /未获准访问/);

  assert.match(buildBotIdentityContext(store, projectChat.workspaceId, personal.id), /个人助理/,
    '个人 Bot 在显式选择的项目会话中必须保留自身身份');
  store.createMemory({ scope: 'project', workspaceId: 'personal', title: '个人偏好', content: 'PERSONAL-ONLY' });
  store.createMemory({ scope: 'project', workspaceId: workspace.id, title: '项目约束', content: 'PROJECT-ONLY' });
  const projectContext = buildMemoryContext(store, workspace.id, personal.id);
  assert.doesNotMatch(projectContext, /PERSONAL-ONLY/);
  assert.match(projectContext, /PROJECT-ONLY/);

  await assert.rejects(() => service.createBot({
    kind: 'personal', name: '冲突类型', workspaceId: workspace.id,
    preferredHarnessId: 'creaone-native',
  }), /个人助理必须使用个人空间/);
  await assert.rejects(() => service.updateBot(project.id, { timezone: 'Mars/Olympus' }),
    /有效的 IANA 时区/);
});

test('Bot 与记忆 PATCH 只更新显式字段，不重置类型、预算、启用或归档状态', async t => {
  const { service, workspace } = setup(t);
  const bot = await service.createBot({
    kind: 'personal', name: '助理', preferredHarnessId: 'creaone-native',
    authorizedWorkspaceIds: [workspace.id], timezone: 'Asia/Shanghai',
    dailyTokenBudget: 12_000, dailyCostBudgetUsd: 3, budgetExceededAction: 'pause_schedules',
  });
  assert.deepEqual(botProfilePatchSchema.parse({ enabled: false }), { enabled: false });
  const disabled = await service.updateBot(bot.id, botProfilePatchSchema.parse({ enabled: false }));
  assert.equal(disabled.kind, 'personal');
  assert.equal(disabled.workspaceId, 'personal');
  assert.deepEqual(disabled.authorizedWorkspaceIds, [workspace.id]);
  assert.equal(disabled.timezone, 'Asia/Shanghai');
  assert.equal(disabled.dailyTokenBudget, 12_000);
  assert.equal(disabled.dailyCostBudgetUsd, 3);
  assert.equal(disabled.budgetExceededAction, 'pause_schedules');
  assert.equal(disabled.enabled, false);
  const cleared = await service.updateBot(
    bot.id, botProfilePatchSchema.parse({ dailyCostBudgetUsd: null }),
  );
  assert.equal(cleared.dailyCostBudgetUsd, undefined, 'PATCH 显式 null 必须能清除旧预算');

  const memory = await service.createBotMemory(bot.id, {
    workspaceId: workspace.id, kind: 'rule', title: '保留标记', content: 'PATCH-KEEP',
    pinned: true, obsolete: true,
  });
  assert.deepEqual(botMemoryPatchSchema.parse({ archived: true }), { archived: true });
  const archived = await service.updateBotMemory(
    memory.id, botMemoryPatchSchema.parse({ archived: true }), bot.id,
  );
  assert.ok(archived.archivedAt);
  assert.equal(archived.pinned, true);
  assert.equal(archived.obsolete, true);
  assert.equal(archived.enabled, true);
  const restored = await service.updateBotMemory(
    memory.id, botMemoryPatchSchema.parse({ archived: false }), bot.id,
  );
  assert.equal(restored.archivedAt, null);
  assert.equal(restored.pinned, true);
  assert.equal(restored.obsolete, true);
});

test('自然语言计划先预览后确认；修改、暂停、恢复、取消都要求后续用户确认', async t => {
  const { store, workspace, service } = setup(t);
  const bot = await service.createBot({
    name: '办公助理', kind: 'personal', preferredHarnessId: 'creaone-native',
    authorizedWorkspaceIds: [workspace.id], timezone: 'Asia/Shanghai',
  });
  const session = await service.newBotChat(bot.id, undefined, workspace.id);
  appendUser(store, session.id, '每天上午 9 点检查待办，仅异常时通知，发到这个对话');
  const controller = new BotProductivityController(store, () => service);
  const context = { sessionId: session.id, turnId: 'turn-chat', botId: bot.id };

  const prepared = await controller.prepareSchedule(context, {
    action: 'create',
    text: '每天上午 9 点检查待办，仅异常时通知，发到这个对话',
  });
  assert.equal(prepared.status, 'awaiting_confirmation');
  assert.equal(prepared.preview.timezone, 'Asia/Shanghai');
  assert.equal(prepared.preview.reportPolicy, '仅异常通知');
  assert.equal(prepared.preview.destination, '原始 Bot 对话');
  assert.ok(prepared.preview.nextDueAt);
  assert.equal(service.schedules(bot.id).length, 0, '预览阶段不得保存计划');
  await assert.rejects(() => controller.commitSchedule(context, {
    confirmationId: prepared.confirmationId,
  }), /后续消息中明确确认/);

  await confirm(store, session.id, prepared);
  const created = await controller.commitSchedule(context, { confirmationId: prepared.confirmationId });
  assert.equal(created.applied, true);
  assert.equal(created.schedule.workspaceId, workspace.id);
  assert.equal(created.schedule.originSessionId, session.id);
  assert.equal(created.schedule.notifyPolicy, 'on_anomaly');
  assert.equal(controller.schedules(context).length, 1, '对话工具必须能列出当前 Bot 已保存计划');

  appendUser(store, session.id, '把检查改为每周五上午 10 点');
  const updatePreview = await controller.prepareSchedule(context, {
    action: 'update', scheduleId: created.schedule.id, text: '改成每周五上午 10 点',
  });
  await confirm(store, session.id, updatePreview);
  const updated = await controller.commitSchedule(context, { confirmationId: updatePreview.confirmationId });
  assert.deepEqual(updated.schedule.normalizedRule, { scheduleType: 'weekly', time: '10:00', weekdays: [5] });
  assert.equal(updated.schedule.prompt, created.schedule.prompt, '仅改时间时保留原任务内容');

  for (const [action, expectedEnabled] of [['pause', false], ['resume', true]]) {
    appendUser(store, session.id, `${action === 'pause' ? '暂停' : '恢复'}该计划`);
    const preview = await controller.prepareSchedule(context, { action, scheduleId: created.schedule.id });
    await confirm(store, session.id, preview);
    const result = await controller.commitSchedule(context, { confirmationId: preview.confirmationId });
    assert.equal(result.schedule.enabled, expectedEnabled);
  }

  appendUser(store, session.id, '取消这个计划');
  const cancelPreview = await controller.prepareSchedule(context, { action: 'cancel', scheduleId: created.schedule.id });
  await confirm(store, session.id, cancelPreview);
  await controller.commitSchedule(context, { confirmationId: cancelPreview.confirmationId });
  assert.equal(service.schedules(bot.id).length, 0);
});

test('自然语言计划补齐中文时刻、相对提醒和“有异常才通知我”典型表达', () => {
  const now = new Date('2026-12-27T01:02:03.000Z');
  const daily = draftScheduleFromText(
    '每天早上九点检查待办，有异常才通知我，发到这个对话', 'Asia/Shanghai', now,
  );
  assert.deepEqual(daily?.input.rule, { scheduleType: 'daily', time: '09:00' });
  assert.equal(daily?.input.notifyPolicy, 'on_anomaly');
  assert.equal(daily?.input.deliveryMode, 'origin_chat');

  const later = draftScheduleFromText('20分钟后提醒我复核发布状态', 'Asia/Shanghai', now);
  assert.deepEqual(later?.input.rule, {
    scheduleType: 'once', runAt: '2026-12-27T01:22:03.000Z',
  });
  assert.equal(later?.preview.nextDueAt, '2026-12-27T01:22:03.000Z');
});

test('一次性、间隔与夏令时计划使用确定时间；错过后按策略推进且不会重复唤醒', async t => {
  const once = nextScheduleDue(
    { scheduleType: 'once', runAt: '2026-12-28T01:00:00.000Z' },
    'Asia/Shanghai', new Date('2026-12-27T00:00:00.000Z'),
  );
  assert.equal(once, '2026-12-28T01:00:00.000Z');
  assert.equal(nextScheduleDue(
    { scheduleType: 'once', runAt: '2026-12-28T01:00:00.000Z' },
    'Asia/Shanghai', new Date('2026-12-28T01:00:00.000Z'),
  ), null);
  assert.equal(nextScheduleDue(
    { scheduleType: 'interval', everyMinutes: 90, startAt: '2026-12-27T00:00:00.000Z' },
    'UTC', new Date('2026-12-27T01:31:00.000Z'),
  ), '2026-12-27T03:00:00.000Z');

  const beforeSpringForward = nextScheduleDue(
    { scheduleType: 'daily', time: '09:00' },
    'America/New_York', new Date('2026-03-07T15:00:00.000Z'),
  );
  assert.equal(beforeSpringForward, '2026-03-08T13:00:00.000Z', '夏令时切换后仍应是本地 09:00');
  assert.equal(nextScheduleDue(
    { scheduleType: 'daily', time: '09:00' },
    'America/New_York', new Date('2026-10-31T13:00:00.000Z'),
  ), '2026-11-01T14:00:00.000Z', '回拨后仍应是本地 09:00');
  assert.equal(nextScheduleDue(
    { scheduleType: 'daily', time: '02:30' },
    'America/New_York', new Date('2026-03-07T18:00:00.000Z'),
  ), '2026-03-08T07:30:00.000Z', '春季跳过的本地空档顺延到 03:30，不得回退到 01:30');
  assert.equal(nextScheduleDue(
    { scheduleType: 'daily', time: '01:30' },
    'America/New_York', new Date('2026-10-31T18:00:00.000Z'),
  ), '2026-11-01T05:30:00.000Z', '秋季重复的本地时刻选择首次出现');

  const source = draftScheduleFromText('每天上午 9 点检查并回到原对话', 'Asia/Shanghai',
    new Date('2026-12-27T00:00:00.000Z'));
  assert.equal(source.input.rule.scheduleType, 'daily');
  assert.equal(source.input.deliveryMode, 'origin_chat');
  assert.equal(draftScheduleFromText('尽快检查项目', 'Asia/Shanghai',
    new Date('2026-12-27T00:00:00.000Z')), null, '模糊时间不得猜测或调用模型补全');
  assert.equal(draftScheduleFromText('2026-13-40 09:00 检查', 'Asia/Shanghai',
    new Date('2026-12-27T00:00:00.000Z')), null, '无效日历日期不得被自动滚动');
  assert.equal(draftScheduleFromText('2026-12-28 09:00 检查', 'America/New_York',
    new Date('2026-12-27T00:00:00.000Z')).input.rule.runAt,
  '2026-12-28T14:00:00.000Z', '未写偏移的 ISO 时间按计划时区解释');
  assert.equal(draftScheduleFromText('2026-12-28T09:00:00+08:00 检查', 'America/New_York',
    new Date('2026-12-27T00:00:00.000Z')).input.rule.runAt,
  '2026-12-28T01:00:00.000Z', '显式偏移必须保持为绝对时刻');

  const { store, service, workspace, turns } = setup(t);
  const bot = await service.createBot({
    name: '巡检', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    permissionCap: 'read_only', allowedHarnesses: ['creaone-native'],
  });
  const repeat = await service.createSchedule(bot.id, {
    jobKind: 'general', enabled: true, prompt: '检查', timezone: 'Asia/Shanghai', catchUpPolicy: 'latest',
    rule: { scheduleType: 'interval', everyMinutes: 60, startAt: new Date(Date.now() - 3 * 60 * 60_000).toISOString() },
  });
  await assert.rejects(() => service.createSchedule(bot.id, {
    jobKind: 'general', enabled: true, prompt: '过期一次任务', timezone: 'UTC',
    rule: { scheduleType: 'once', runAt: '2020-01-01T00:00:00.000Z' },
  }), /执行时间已经过去/u);
  store.run('UPDATE bot_schedules SET next_due_at=? WHERE id=?',
    new Date(Date.now() - 3 * 60 * 60_000).toISOString(), repeat.id);
  await service.runDueSchedules();
  await service.runDueSchedules();
  assert.equal(turns.length, 1, '停机后同一间隔计划最多补跑一次');
  assert.ok(Date.parse(service.repository.schedule(repeat.id).nextDueAt) > Date.now());

  const fixedStart = new Date(Date.now() - 75 * 60_000);
  const fixed = await service.createSchedule(bot.id, {
    jobKind: 'general', enabled: true, prompt: '固定节拍', timezone: 'UTC', catchUpPolicy: 'latest',
    rule: { scheduleType: 'interval', everyMinutes: 30, startAt: fixedStart.toISOString() },
  });
  store.run('UPDATE bot_schedules SET next_due_at=? WHERE id=?', fixedStart.toISOString(), fixed.id);
  await service.runDueSchedules();
  assert.equal(
    Date.parse(service.repository.schedule(fixed.id).nextDueAt) - fixedStart.getTime(),
    90 * 60_000, '延迟唤醒后间隔计划仍保持原固定节拍，不以当前时刻重新起算',
  );
});

test('每日预算覆盖 Token、调用、时长与未知费用，并按策略阻止或暂停后台计划', async t => {
  const { store, service, workspace, turns } = setup(t);
  const bot = await service.createBot({
    name: '预算 Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], permissionCap: 'read_only',
    timezone: 'Asia/Shanghai', dailyCallBudget: 1, dailyTokenBudget: 100,
    dailyDurationMsBudget: 60_000, budgetExceededAction: 'pause_schedules',
  });
  const home = await service.openBotChat(bot.id);
  const schedule = await service.createSchedule(bot.id, {
    jobKind: 'general', enabled: true, prompt: '后台检查', timezone: 'Asia/Shanghai',
    rule: { scheduleType: 'daily', time: '09:00' },
  });
  const day = botUsageDay(new Date(), bot.timezone);
  service.repository.recordBotUsage({
    type: 'recordBotUsage', botId: bot.id, sessionId: home.id, turnId: 'usage-1',
    usageDay: day, timezone: bot.timezone,
    usage: { calls: 1, inputTokens: 60, outputTokens: 40, elapsedMs: 60_000 }, revision: 1,
    updatedAt: new Date().toISOString(),
  });
  const usage = service.botUsage(bot.id);
  assert.equal(usage.calls, 1);
  assert.equal(usage.inputTokens + usage.outputTokens, 100);
  assert.equal(usage.durationMs, 60_000);
  assert.equal(usage.exceeded, true);
  assert.equal(usage.cost.status, 'unknown', '没有可靠价格时不得虚构费用');

  store.run('UPDATE bot_schedules SET next_due_at=? WHERE id=?',
    new Date(Date.now() - 60_000).toISOString(), schedule.id);
  await service.runDueSchedules();
  assert.equal(turns.length, 0);
  assert.equal(service.repository.schedule(schedule.id).enabled, false, '超限策略应暂停计划');
  await assert.rejects(() => service.createSchedule(bot.id, {
    jobKind: 'general', enabled: true, prompt: 'again', timezone: 'Asia/Shanghai',
    rule: { scheduleType: 'daily', time: '10:00' },
  }), /超过预算/);

  const unknown = summarizeBotUsage({
    id: 'cost', timezone: 'UTC', dailyCostBudgetUsd: 1, budgetExceededAction: 'block_new',
  }, [{ calls: 1, inputTokens: 1, outputTokens: 1, elapsedMs: 1 }]);
  assert.equal(unknown.cost.status, 'unknown');
  assert.equal(unknown.budgets.costUsd.exceeded, null);
  assert.equal(unknown.exceeded, true, '设置了费用预算但价格未知时必须保守阻止继续消耗');

  const consultBudgeted = await service.createBot({
    name: '咨询预算 Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], permissionCap: 'read_only', dailyCallBudget: 1,
  });
  service.repository.recordBotUsage({
    type: 'recordBotUsage', botId: consultBudgeted.id, sessionId: home.id, turnId: 'consult-budget',
    usageDay: botUsageDay(new Date(), consultBudgeted.timezone), timezone: consultBudgeted.timezone,
    usage: { calls: 1, inputTokens: 10, outputTokens: 5, elapsedMs: 100 }, revision: 1,
    updatedAt: new Date().toISOString(),
  });
  await assert.rejects(() => service.consultBot(consultBudgeted.id, { question: '还能调用吗？' }),
    /用量已超过预算|费用无法确认/u);
});

test('普通对话与咨询共享同一预算，并发预占和运行中用量均不能绕过限额', async t => {
  const release = Promise.withResolvers();
  let started = 0;
  const model = new MockLanguageModelV3({
    doGenerate: async () => {
      started += 1;
      await release.promise;
      return textResponse('已给出咨询意见', 40, 10);
    },
  });
  const { store, service, workspace } = setup(t, { models: fakeModels(model) });
  const bot = await service.createBot({
    name: '并发预算 Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], permissionCap: 'read_only',
    dailyCallBudget: 1, dailyTokenBudget: 100,
  });
  const chat = await service.openBotChat(bot.id);

  const first = service.consultBot(bot.id, { question: '第一次咨询' });
  await waitFor(() => started === 1, '第一条咨询应进入模型调用');
  await assert.rejects(() => service.consultBot(bot.id, { question: '并发咨询' }),
    /用量已超过预算|费用无法确认/u);
  assert.throws(() => service.budget.reserve(bot.id, { sessionId: chat.id, turnId: 'parallel-turn' }),
    /用量已超过预算|费用无法确认/u,
    '同一协调器下普通轮次也必须被进行中的咨询预占阻止');
  release.resolve();
  assert.equal((await first).status, 'succeeded');

  const nativeCalls = [];
  const native = {
    id: 'creaone-native',
    capabilities: { enforcedReadOnly: true, canBeMaster: true, canInjectMcp: true, supportsSteering: true },
    loop: { isActive: () => false, usage: undefined },
    select: () => ({ id: 'mock-model', provider: { id: 'mock-provider', apiType: 'openai-compatible', baseUrl: 'http://localhost' } }),
    contextWindow: () => 32_000,
    run: async () => { nativeCalls.push('unexpected'); },
  };
  const router = botRouter(store, native, service.budget);
  assert.throws(() => router.start(chat.id, { content: '普通对话不能绕过咨询用量' }),
    /用量已超过预算|费用无法确认/u);
  assert.equal(nativeCalls.length, 0, '预算阻止必须发生在模型和工具开始前');

  const runningBot = await service.createBot({
    name: '运行中预算 Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], permissionCap: 'read_only', dailyTokenBudget: 100,
  });
  const runningChat = await service.openBotChat(runningBot.id);
  await service.budget.noteTaskUsage({
    botId: runningBot.id, sessionId: runningChat.id, turnId: 'still-running',
    usage: { calls: 1, inputTokens: 70, outputTokens: 30, elapsedMs: 20 }, revision: 1,
  });
  assert.equal(service.botUsage(runningBot.id).exceeded, true);
  assert.throws(() => router.start(runningChat.id, { content: '运行中已达上限还不能继续' }),
    /用量已超过预算|费用无法确认/u);
});

test('预算“停止当前运行”在越过硬限额后中止对应 Bot 轮次，而不是取消刚好用满的正常结果', async t => {
  const { service, workspace, aborts } = setup(t);
  const bot = await service.createBot({
    name: '停止运行 Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], dailyTokenBudget: 10, budgetExceededAction: 'stop_active',
  });
  const chat = await service.openBotChat(bot.id);
  service.observeEvent('task_usage', {
    sessionId: chat.id, turnId: 'at-limit', running: true, revision: 1,
    calls: 1, inputTokens: 10, outputTokens: 0, elapsedMs: 10,
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(aborts.length, 0, '刚好用满限额不得误取消已正常结束的末次模型调用');

  service.observeEvent('task_usage', {
    sessionId: chat.id, turnId: 'over-limit', running: true, revision: 2,
    calls: 1, inputTokens: 11, outputTokens: 0, elapsedMs: 10,
  });
  await waitFor(() => aborts.some(item => item.turnId === 'over-limit'),
    '越过硬限额后应按策略中止对应当前轮次');
});

test('记忆归档、恢复与最近使用沿用原分桶；整理建议只提示不删除', async t => {
  const { store, service, workspace } = setup(t);
  const bot = await service.createBot({
    name: '记忆 Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
  });
  const memory = await service.createBotMemory(bot.id, {
    workspaceId: workspace.id, kind: 'rule', title: '交付规范', content: 'MEMORY-ARCHIVE-MARKER',
  });
  const writes = [];
  const repository = new ProjectControlRepository(store);
  const writer = {
    enqueue: op => {
      writes.push(op);
      return Promise.resolve(repository.execute(op));
    },
  };
  assert.match(buildMemoryContext(store, workspace.id, bot.id, writer), /MEMORY-ARCHIVE-MARKER/);
  assert.equal(writes.at(-1)?.type, 'touchBotMemoryUsage', '最近使用时间必须经统一写入队列落库');
  assert.ok(service.botMemories(bot.id, workspace.id, true).find(item => item.id === memory.id).lastUsedAt);

  const archived = await service.updateBotMemory(memory.id, { archived: true }, bot.id);
  assert.ok(archived.archivedAt);
  assert.doesNotMatch(buildMemoryContext(store, workspace.id, bot.id), /MEMORY-ARCHIVE-MARKER/);
  assert.equal(service.botMemories(bot.id, workspace.id, true).find(item => item.id === memory.id).id, memory.id);

  const restored = await service.updateBotMemory(memory.id, { archived: false }, bot.id);
  assert.equal(restored.archivedAt, null);
  assert.match(buildMemoryContext(store, workspace.id, bot.id), /MEMORY-ARCHIVE-MARKER/);

  await service.createBotMemory(bot.id, {
    workspaceId: workspace.id, kind: 'fact', title: '重复一', content: 'duplicate content',
  });
  await service.createBotMemory(bot.id, {
    workspaceId: workspace.id, kind: 'fact', title: '重复二', content: 'duplicate content',
  });
  const suggestions = service.botMemorySuggestions(bot.id);
  assert.ok(suggestions.some(item => item.kind === 'duplicate' && item.memoryIds.length === 2));
  assert.equal(service.botMemories(bot.id, workspace.id).filter(item => item.content === 'duplicate content').length, 2,
    '整理建议不得自动合并或删除记忆');
});

test('轻量咨询单次无工具调用、受超时与 Token 上限约束，并记录调用链和日用量', async t => {
  const captured = [];
  const model = new MockLanguageModelV3({
    doGenerate: async options => {
      captured.push(options);
      return textResponse('建议先验证 Windows 实机路径。', 120, 24);
    },
  });
  const { store, service, workspace } = setup(t, { models: fakeModels(model) });
  const caller = await service.createBot({
    name: '调用方', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
  });
  const recipient = await service.createBot({
    name: '审查专家', workspaceId: workspace.id, preferredHarnessId: 'codex',
    allowedHarnesses: ['codex'], permissionCap: 'read_only',
  });
  const source = await service.openBotChat(caller.id);
  const consultation = await service.consultBot(recipient.id, {
    question: '这个方案的主要风险是什么？', callerBotId: caller.id,
    sourceSessionId: source.id, workspaceId: workspace.id,
    timeoutMs: 2_000, maxOutputTokens: 128,
  });
  assert.equal(consultation.status, 'succeeded');
  assert.equal(consultation.answer, '建议先验证 Windows 实机路径。');
  assert.equal(consultation.callerBotId, caller.id);
  assert.equal(consultation.sourceSessionId, source.id);
  assert.equal(captured.length, 1, '咨询只能发起一次模型请求');
  assert.equal(captured[0].tools?.length ?? 0, 0, '咨询不得注册或执行工具');
  assert.equal(captured[0].maxOutputTokens, 128);

  const usage = service.botUsage(recipient.id);
  assert.equal(usage.calls, 1);
  assert.equal(usage.inputTokens, 120);
  assert.equal(usage.outputTokens, 24);
  assert.equal(usage.cost.status, 'unknown');
  assert.equal(service.tasks({ workspaceId: workspace.id }).total, 0, '咨询不得创建执行任务');

  const timedOutModel = new MockLanguageModelV3({
    doGenerate: async () => {
      const error = new Error('timed out');
      error.name = 'TimeoutError';
      throw error;
    },
  });
  const timed = setup(t, { models: fakeModels(timedOutModel) });
  const recipient2 = await timed.service.createBot({
    name: '超时专家', workspaceId: timed.workspace.id, preferredHarnessId: 'creaone-native',
  });
  const result = await timed.service.consultBot(recipient2.id, { question: '检查风险', timeoutMs: 1_000 });
  assert.equal(result.status, 'timed_out');
  assert.equal(result.answer, null);
});

test('Bot 部门目录、独立委派去重与循环防护；默认只建卡，显式确认才启动', async t => {
  const { store, service, workspace, turns } = setup(t);
  const caller = await service.createBot({
    name: '需求 Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], permissionCap: 'read_only',
  });
  const recipient = await service.createBot({
    name: '实现 Bot', workspaceId: workspace.id, preferredHarnessId: 'codex',
    allowedHarnesses: ['codex'], permissionCap: 'standard',
  });
  const session = await service.openBotChat(caller.id);
  const controller = new BotProductivityController(store, () => service);
  const context = { sessionId: session.id, turnId: 'delegate-turn', botId: caller.id };
  assert.ok(controller.catalog(context).some(item => item.id === recipient.id));

  appendUser(store, session.id, '请实现 Bot 修复登录并补测试');
  const prepared = controller.prepareDelegate(context, {
    recipientBotId: recipient.id, workspaceId: workspace.id, title: '修复登录',
    description: '补测试', acceptanceCriteria: ['测试通过'], start: false,
  });
  assert.equal(prepared.status, 'awaiting_confirmation');
  assert.equal(service.tasks({ workspaceId: workspace.id }).total, 0);
  await confirm(store, session.id, prepared);
  const created = await controller.commitDelegate(context, { confirmationId: prepared.confirmationId });
  assert.equal(created.task.status, 'todo');
  assert.equal(created.task.assigneeId, recipient.id);
  assert.match(created.task.sourceRef, new RegExp(caller.id));
  assert.match(created.task.sourceRef, new RegExp(session.id));
  assert.equal(turns.length, 0, '未明确允许时只建卡，不自动启动');

  const duplicate = await service.delegateBotTask(recipient.id, {
    callerBotId: caller.id, workspaceId: workspace.id, title: '修复登录', description: '补测试',
    sourceSessionId: session.id, start: false,
  });
  assert.equal(duplicate.id, created.task.id, '相同调用方、接收方、来源和任务指纹必须复用任务卡');

  appendUser(store, session.id, '确认并启动另一个任务');
  const starts = controller.prepareDelegate(context, {
    recipientBotId: recipient.id, workspaceId: workspace.id, title: '独立启动任务', start: true,
  });
  await confirm(store, session.id, starts);
  const started = await controller.commitDelegate(context, { confirmationId: starts.confirmationId });
  assert.equal(started.task.status, 'in_progress');
  assert.equal(turns.length, 1);

  const parent = service.repository.createProjectTask(crypto.randomUUID(), {
    workspaceId: workspace.id, title: '父任务', description: '', priority: 'normal', acceptanceCriteria: [],
    assigneeKind: 'bot', assigneeId: caller.id,
  });
  const child = await service.delegateBotTask(recipient.id, {
    callerBotId: caller.id, workspaceId: workspace.id, title: '子任务', sourceTaskId: parent.id,
  });
  await assert.rejects(() => service.delegateBotTask(caller.id, {
    callerBotId: recipient.id, workspaceId: workspace.id, title: '循环回去',
    sourceTaskId: child.id,
  }), /循环 Bot 委派/);
});

test('定时结果经单写通道和 SSE 投递原对话，并按“每次/仅异常”准确标记通知状态', async t => {
  const published = [];
  const { store, service, workspace } = setup(t, { publish: (type, data) => published.push({ type, data }) });
  const bot = await service.createBot({
    name: '汇报 Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], permissionCap: 'read_only',
  });
  const origin = await service.openBotChat(bot.id);
  const always = await service.createSchedule(bot.id, {
    jobKind: 'weekly_report', enabled: true, prompt: '生成周报', timezone: 'Asia/Shanghai',
    deliveryMode: 'origin_chat', originSessionId: origin.id, notifyPolicy: 'always',
    rule: { scheduleType: 'daily', time: '09:00' },
  });
  const abnormalOnly = await service.createSchedule(bot.id, {
    jobKind: 'weekly_report', enabled: true, prompt: '只报异常', timezone: 'Asia/Shanghai',
    deliveryMode: 'origin_chat', originSessionId: origin.id, notifyPolicy: 'on_anomaly',
    rule: { scheduleType: 'daily', time: '10:00' },
  });

  const runAlways = await service.runScheduleNow(always.id, bot.id);
  store.append(runAlways.sessionId, 'assistant', 'assistant_message', {
    sessionId: runAlways.sessionId, turnId: runAlways.turnId, content: '本周所有检查正常',
  });
  service.observeEvent('turn_completed', {
    sessionId: runAlways.sessionId, turnId: runAlways.turnId, finishReason: 'stop',
  });
  await waitFor(() => service.repository.run(runAlways.id).status === 'succeeded'
    && service.repository.run(runAlways.id).notifyState === 'notified',
  '每次汇报的执行应完成收尾并标记已投递');
  const delivered = store.get(
    `SELECT payload_json AS payloadJson FROM events WHERE session_id=? AND type='bot_schedule_result'`,
    origin.id,
  );
  assert.ok(delivered, '每次汇报计划必须把结果写入原对话');
  assert.match(JSON.parse(delivered.payloadJson).summary, /本周所有检查正常/);
  assert.equal(service.repository.run(runAlways.id).notifyState, 'notified');
  assert.ok(published.some(item => item.type === 'bot_schedule_result'
    && item.data.scheduleId === always.id));

  const runAbnormal = await service.runScheduleNow(abnormalOnly.id, bot.id);
  appendScheduleResult(store, runAbnormal, 'normal', '检查完成，未发现异常', ['tests:ok']);
  service.observeEvent('turn_completed', {
    sessionId: runAbnormal.sessionId, turnId: runAbnormal.turnId, finishReason: 'stop',
  });
  await waitFor(() => service.repository.run(runAbnormal.id).status === 'succeeded',
    '仅异常通知的执行应完成收尾');
  const count = store.get(
    `SELECT count(*) AS count FROM events WHERE session_id=? AND type='bot_schedule_result'`,
    origin.id,
  ).count;
  assert.equal(count, 1, '仅异常通知的成功计划不得打扰原对话');
  assert.equal(service.repository.run(runAbnormal.id).notifyState, 'silent');

  const runAnomaly = await service.runScheduleNow(abnormalOnly.id, bot.id);
  appendScheduleResult(store, runAnomaly, 'anomaly', '支付重试任务出现持续积压', ['queue:42']);
  service.observeEvent('turn_completed', {
    sessionId: runAnomaly.sessionId, turnId: runAnomaly.turnId, finishReason: 'stop',
  });
  await waitFor(() => service.repository.run(runAnomaly.id).status === 'succeeded'
    && service.repository.run(runAnomaly.id).notifyState === 'notified',
  'Agent 正常完成但业务异常时必须按仅异常策略通知');
  const anomalyEvent = store.get(
    `SELECT payload_json AS payloadJson FROM events
     WHERE session_id=? AND type='bot_schedule_result'
       AND json_extract(payload_json,'$.runId')=?`,
    origin.id, runAnomaly.id,
  );
  assert.match(JSON.parse(anomalyEvent.payloadJson).summary, /业务异常.*支付重试任务/u);
  assert.equal(JSON.parse(anomalyEvent.payloadJson).businessStatus, 'anomaly');

  const runUnknown = await service.runScheduleNow(abnormalOnly.id, bot.id);
  service.observeEvent('turn_completed', {
    sessionId: runUnknown.sessionId, turnId: runUnknown.turnId, finishReason: 'stop',
  });
  await waitFor(() => service.repository.run(runUnknown.id).status === 'succeeded'
    && service.repository.run(runUnknown.id).notifyState === 'notified',
  '缺少结构化业务结论时必须按未知结果通知，不能默认静默');
  const unknownEvent = store.get(
    `SELECT payload_json AS payloadJson FROM events
     WHERE session_id=? AND type='bot_schedule_result'
       AND json_extract(payload_json,'$.runId')=?`,
    origin.id, runUnknown.id,
  );
  assert.match(JSON.parse(unknownEvent.payloadJson).summary, /未知结果/u);
  assert.equal(JSON.parse(unknownEvent.payloadJson).businessStatus, 'unknown');
});

test('定时通知投递失败后保留持久 Outbox，重启扫描可按确定性事件重试且不丢状态', async t => {
  const { store, service, workspace } = setup(t);
  const bot = await service.createBot({
    name: '恢复 Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], permissionCap: 'read_only',
  });
  const origin = await service.openBotChat(bot.id);
  const schedule = await service.createSchedule(bot.id, {
    jobKind: 'general', enabled: true, prompt: '检查任务', timezone: 'Asia/Shanghai',
    deliveryMode: 'origin_chat', originSessionId: origin.id, notifyPolicy: 'always',
    rule: { scheduleType: 'daily', time: '09:00' },
  });
  const run = await service.runScheduleNow(schedule.id, bot.id);
  const originalAppend = store.append.bind(store);
  let failDelivery = true;
  store.append = (sessionId, role, type, payload, eventId, createdAt) => {
    if (failDelivery && type === 'bot_schedule_result') {
      failDelivery = false;
      throw new Error('模拟通知写入失败');
    }
    return originalAppend(sessionId, role, type, payload, eventId, createdAt);
  };
  service.observeEvent('turn_completed', {
    sessionId: run.sessionId, turnId: run.turnId, finishReason: 'stop',
  });
  const outbox = await waitFor(() => {
    const item = store.get(
      `SELECT id, attempts, state, last_error AS lastError FROM execution_outbox
       WHERE run_id=? AND delivery_kind='schedule_notification'`, run.id,
    );
    return item?.attempts === 1 && item.state === 'pending' ? item : undefined;
  }, '投递失败后应保留待重试的持久化 Outbox');
  assert.match(outbox.lastError, /模拟通知写入失败/u);
  assert.equal(service.repository.run(run.id).notifyState, 'pending');
  store.run('UPDATE execution_outbox SET next_attempt_at=? WHERE id=?',
    new Date(Date.now() - 1_000).toISOString(), outbox.id);

  await service.start();
  await waitFor(() => service.repository.run(run.id).notifyState === 'notified',
    '重启扫描应完成持久化通知重试');
  const delivered = store.get(
    `SELECT payload_json AS payloadJson FROM events
     WHERE session_id=? AND type='bot_schedule_result'
       AND json_extract(payload_json,'$.runId')=?`,
    origin.id, run.id,
  );
  assert.ok(delivered);
  const completed = store.get('SELECT state, attempts FROM execution_outbox WHERE id=?', outbox.id);
  assert.deepEqual({ state: completed.state, attempts: completed.attempts }, { state: 'dispatched', attempts: 2 });
  service.dispose();
});

test('计划编辑或删除后，待重试通知按不可变快照完成投递', async t => {
  const { store, service, bot, origin, schedule, run, outbox } = await pendingScheduleNotification(t);
  const edited = await service.updateSchedule(schedule.id, {
    prompt: '已修改的任务', notifyPolicy: 'always', deliveryMode: 'run_record', originSessionId: null,
  }, bot.id);
  assert.equal(edited.originSessionId, null);
  await service.deleteSchedule(schedule.id, bot.id);
  assert.equal(service.repository.run(run.id).scheduleId, null, '删除计划后历史 Run 的计划引用应为空');

  store.run('UPDATE execution_outbox SET next_attempt_at=? WHERE id=?',
    new Date(Date.now() - 1_000).toISOString(), outbox.id);
  await service.start();
  await waitFor(() => service.repository.run(run.id).notifyState === 'notified',
    '计划编辑或删除不能阻止已冻结结果通知的投递');

  const delivered = store.get(
    `SELECT payload_json AS payloadJson FROM events
     WHERE session_id=? AND type='bot_schedule_result'
       AND json_extract(payload_json,'$.runId')=?`,
    origin.id, run.id,
  );
  assert.ok(delivered);
  const payload = JSON.parse(delivered.payloadJson);
  assert.equal(payload.scheduleId, schedule.id, '通知应保留完成时的计划身份');
  assert.equal(payload.notification, 'on_anomaly', '后续编辑不得改写已排队通知的汇报策略');
  assert.match(payload.summary, /发现业务异常/u);
  const completed = store.get('SELECT state FROM execution_outbox WHERE id=?', outbox.id);
  assert.equal(completed.state, 'dispatched');
});

test('旧版只记录原对话的待重试通知在计划删除后仍可完成投递', async t => {
  const { store, service, bot, origin, schedule, run, outbox } = await pendingScheduleNotification(t);
  store.run('UPDATE execution_outbox SET payload_json=? WHERE id=?',
    JSON.stringify({ scheduleId: schedule.id, originSessionId: origin.id }), outbox.id);
  await service.deleteSchedule(schedule.id, bot.id);
  assert.equal(service.repository.run(run.id).scheduleId, null);

  store.run('UPDATE execution_outbox SET next_attempt_at=? WHERE id=?',
    new Date(Date.now() - 1_000).toISOString(), outbox.id);
  await service.start();
  await waitFor(() => service.repository.run(run.id).notifyState === 'notified',
    '升级前的待重试通知应使用其已记录的原对话继续投递');
  const delivered = store.get(
    `SELECT payload_json AS payloadJson FROM events
     WHERE session_id=? AND type='bot_schedule_result'
       AND json_extract(payload_json,'$.runId')=?`,
    origin.id, run.id,
  );
  assert.ok(delivered);
  assert.match(JSON.parse(delivered.payloadJson).summary, /发现业务异常/u);
});

test('原对话删除后待重试通知进入失败终态并保留原因', async t => {
  const { store, service, origin, run, outbox } = await pendingScheduleNotification(t);
  store.deleteSession(origin.id);
  store.run('UPDATE execution_outbox SET next_attempt_at=? WHERE id=?',
    new Date(Date.now() - 1_000).toISOString(), outbox.id);
  await service.start();
  const failed = await waitFor(() => {
    const item = store.get(
      'SELECT state, last_error AS lastError FROM execution_outbox WHERE id=?', outbox.id,
    );
    return item?.state === 'failed' ? item : undefined;
  }, '原对话失效后通知必须进入明确失败终态，不能永久 pending');
  assert.match(failed.lastError, /原对话已失效/u);
  assert.equal(service.repository.run(run.id).notifyState, 'failed');
});

test('执行失败通知快照使用本次具体失败原因，而不是写入前的旧 run.reason', async t => {
  const { store, service, workspace } = setup(t);
  const bot = await service.createBot({
    name: '失败通知 Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
    allowedHarnesses: ['creaone-native'], permissionCap: 'read_only',
  });
  const origin = await service.openBotChat(bot.id);
  const schedule = await service.createSchedule(bot.id, {
    jobKind: 'general', enabled: true, prompt: '检查任务', timezone: 'Asia/Shanghai',
    deliveryMode: 'origin_chat', originSessionId: origin.id, notifyPolicy: 'always',
    rule: { scheduleType: 'daily', time: '09:00' },
  });
  const run = await service.runScheduleNow(schedule.id, bot.id);
  const failureReason = '模型提供方返回 502，定时检查未完成';
  service.observeEvent('turn_error', {
    sessionId: run.sessionId, turnId: run.turnId, recoverable: false, message: failureReason,
  });
  await waitFor(() => service.repository.run(run.id).status === 'failed'
    && service.repository.run(run.id).notifyState === 'notified',
  '失败执行应完成收尾并投递通知');

  assert.equal(service.repository.run(run.id).reason, failureReason);
  const delivered = store.get(
    `SELECT payload_json AS payloadJson FROM events
     WHERE session_id=? AND type='bot_schedule_result'
       AND json_extract(payload_json,'$.runId')=?`,
    origin.id, run.id,
  );
  assert.ok(delivered);
  const payload = JSON.parse(delivered.payloadJson);
  assert.ok(payload.summary.includes(failureReason), '失败通知必须带本次具体失败原因');
  assert.equal(payload.summary.includes('未知错误'), false);
  const outbox = store.get(
    `SELECT payload_json AS payloadJson FROM execution_outbox
     WHERE run_id=? AND delivery_kind='schedule_notification'`, run.id,
  );
  assert.ok(JSON.parse(outbox.payloadJson).summary.includes(failureReason),
    'Outbox 的不可变快照必须直接记录具体失败原因');
});

test('DatabaseWriter 分发定时通知领取、重试、完成与失败终态', { timeout: 15_000 }, async t => {
  const { home, store, service, run, outbox } = await pendingScheduleNotification(t);
  const writer = new DatabaseWriter(home);
  try {
    const claimed = await writer.run({ type: 'claimScheduleNotification', id: outbox.id });
    assert.equal(claimed.state, 'dispatching');
    assert.equal(claimed.attempts, 2);
    const retried = await writer.run({
      type: 'retryScheduleNotification', id: outbox.id, error: '模拟重试',
      nextAttemptAt: new Date(Date.now() - 1_000).toISOString(),
    });
    assert.equal(retried.state, 'pending');
    const completed = await writer.run({
      type: 'completeScheduleNotification', id: outbox.id, runId: run.id,
    });
    assert.equal(completed.state, 'dispatched');
    assert.equal(service.repository.run(run.id).notifyState, 'notified');

    store.run("UPDATE execution_outbox SET state='pending' WHERE id=?", outbox.id);
    store.run("UPDATE execution_runs SET notify_state='pending' WHERE id=?", run.id);
    const failed = await writer.run({
      type: 'failScheduleNotification', id: outbox.id, runId: run.id, error: '目标已失效',
    });
    assert.equal(failed.state, 'failed');
    assert.equal(failed.lastError, '目标已失效');
    assert.equal(service.repository.run(run.id).notifyState, 'failed');
  } finally {
    await writer.close();
  }
});

test('后台运行会话不能借 Bot 工具创建计划、咨询或继续委派', async t => {
  const { store, service, workspace } = setup(t);
  const bot = await service.createBot({
    name: '后台 Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
  });
  const runSession = store.createSession({ workspaceId: workspace.id, title: '独立执行' });
  service.repository.bindBotSession({
    botId: bot.id, sessionId: runSession.id, workspaceId: workspace.id,
    kind: 'run', profileRevision: bot.revision, createdAt: runSession.updatedAt,
  });
  const controller = new BotProductivityController(store, () => service);
  const context = { sessionId: runSession.id, turnId: 'scheduled-turn', botId: bot.id };
  assert.throws(() => controller.catalog(context), /后台定时或任务执行会话/);
  await assert.rejects(() => controller.prepareSchedule(context, {
    action: 'create', text: '每天上午9点检查',
  }), /后台定时或任务执行会话/);
});

test('外部 Agent 只在 Bot 主对话或独立对话获得生产力工具，后台执行会话不暴露', async t => {
  const { store, service, workspace } = setup(t);
  const bot = await service.createBot({
    name: '宿主工具 Bot', workspaceId: workspace.id, preferredHarnessId: 'creaone-native',
  });
  const controller = new BotProductivityController(store, () => service);
  const hostTools = new SessionHostTools({
    store,
    browser: { get: () => ({ supported: false }) },
    snapshots: {},
    gate: {},
    publish: () => {},
    botProductivity: controller,
  });
  const context = sessionId => ({
    sessionId, turnId: 'host-turn', masterHarness: 'codex', depth: 0,
    botId: bot.id, signal: new AbortController().signal,
  });
  const home = await service.openBotChat(bot.id);
  const homeNames = hostTools.tools(context(home.id)).map(tool => tool.name);
  assert.ok(homeNames.includes('creaone_bot_schedule_prepare'));
  assert.ok(homeNames.includes('creaone_bot_schedules'));
  assert.ok(homeNames.includes('creaone_bot_delegate_prepare'));

  const run = store.createSession({ workspaceId: workspace.id, title: '后台定时运行' });
  service.repository.bindBotSession({
    botId: bot.id, sessionId: run.id, workspaceId: workspace.id,
    kind: 'run', profileRevision: bot.revision, createdAt: run.updatedAt,
  });
  const runNames = hostTools.tools(context(run.id)).map(tool => tool.name);
  assert.deepEqual(runNames.filter(name => name.startsWith('creaone_bot_')), []);

  const schedule = await service.createSchedule(bot.id, {
    jobKind: 'general', enabled: true, prompt: '检查异常', timezone: 'Asia/Shanghai',
    rule: { scheduleType: 'daily', time: '09:00' },
  });
  const scheduledRun = await service.runScheduleNow(schedule.id, bot.id);
  store.run(`UPDATE execution_runs SET turn_id='scheduled-turn' WHERE id=?`, scheduledRun.id);
  const scheduledContext = {
    ...context(scheduledRun.sessionId), turnId: 'scheduled-turn',
  };
  const report = hostTools.tools(scheduledContext).find(tool => tool.name === 'report_bot_schedule_result');
  assert.ok(report, '定时运行必须向外部 Agent 暴露结构化业务结论工具');
  await report.run({ status: 'anomaly', summary: '发现业务异常', evidenceRefs: ['job:42'] });
  const recorded = store.get(
    `SELECT payload_json AS payloadJson FROM events
     WHERE session_id=? AND type='bot_schedule_check_result'`, scheduledRun.sessionId,
  );
  assert.equal(JSON.parse(recorded.payloadJson).status, 'anomaly');
});
