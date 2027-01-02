import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { ExternalSessions } from '../src/runtime/external-sessions.ts';
import { ClaudeCodeAdapter } from '../src/runtime/harnesses/claude-code-adapter.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { Store } from '../src/storage/db.ts';

const profileKey = 'a'.repeat(32);

/** 等待会话当前轮次完成终态落库并释放外部会话锁。 */
async function waitTurnSettled(request, sessionId) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const snap = await request(`/sessions/${sessionId}/turn-input`);
    if (snap.code === 0 && snap.data?.turn === null) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`等待会话 ${sessionId} 轮次落盘超时`);
}

function createSource(cwd, initialMessages) {
  const state = {
    cwd,
    cwdAvailable: true,
    active: false,
    revision: 'revision-1',
    revisionCoversHistory: false,
    revisions: [],
    cursorMode: '',
    captureRevision: '',
    updatedAt: '2026-12-17T08:00:00.000Z',
    messages: initialMessages,
    listCalls: 0,
    readCalls: 0,
    captureCalls: 0,
    captureFailures: 0,
    captureEmpty: 0,
    captureUserOnly: 0,
    readWait: undefined,
    pageSize: 100,
    failReadAt: 0,
    runCalls: 0,
    delivered: false,
    recordRunMessages: false,
    promptPrefix: '',
    streamText: '已继续',
    replyText: '已继续',
    assistantSegments: [],
    interleaveExternal: false,
    interruptRun: '',
    latestTurnId: '',
    seenRequests: [],
  };
  const summary = () => ({
    harnessId: 'codex',
    profileKey,
    externalId: 'source-thread-1',
    title: '导入测试会话',
    cwd: state.cwd,
    cwdAvailable: state.cwdAvailable,
    branch: 'main',
    model: 'gpt-test',
    source: 'cli',
    createdAt: '2026-12-16T08:00:00.000Z',
    updatedAt: state.updatedAt,
    active: state.active,
  });
  const adapter = {
    id: 'codex',
    name: 'Codex',
    async probe() {
      return {
        id: 'codex', name: 'Codex', available: true, authenticated: true, version: 'test',
        executablePath: process.execPath, configuredPath: process.execPath, defaultModel: 'gpt-test',
        reason: null, models: [{ id: 'gpt-test', label: 'GPT Test' }],
        capabilities: {
          canBeMaster: true, canInjectMcp: false, supportsResume: true, supportsApprovals: true,
          supportsStreaming: true, supportsOfficeAndBrowser: false,
        },
        checkedAt: new Date().toISOString(),
      };
    },
    externalSessions: {
      harnessId: 'codex',
      get sourceRevisionCoversHistory() {
        return state.revisionCoversHistory;
      },
      async list() {
        state.listCalls++;
        return { sessions: [summary()] };
      },
      async read(_config, input) {
        state.readCalls++;
        if (state.failReadAt === state.readCalls) throw new Error('模拟分页读取失败');
        const wait = state.readWait;
        if (wait) {
          state.readWait = undefined;
          await wait;
        }
        const offset = input.cursor && !state.cursorMode ? Number(input.cursor) : 0;
        const limit = Math.min(input.limit, state.pageSize);
        const page = state.messages.slice(offset, offset + limit);
        let next = offset + page.length < state.messages.length ? String(offset + page.length) : undefined;
        if (state.cursorMode === 'self') {
          next = 'self-loop';
        } else if (state.cursorMode === 'cycle') {
          next = input.cursor === 'cycle-a' ? 'cycle-b' : 'cycle-a';
        }
        if (state.revisions.length) state.revision = state.revisions.shift();
        return {
          summary: summary(),
          profileLabel: 'Codex（测试配置）',
          messages: page,
          ...(next ? { nextCursor: next } : {}),
          sourceRevision: state.revision,
        };
      },
      async captureTurn(_config, input) {
        state.captureCalls++;
        if (state.captureFailures > 0) {
          state.captureFailures--;
          throw new Error('模拟收尾回读失败');
        }
        if (state.captureEmpty > 0) {
          state.captureEmpty--;
          return { summary: summary(), messages: [] };
        }
        const known = new Set(input.knownMessageIds);
        const local = state.messages.filter(message => message.turnId === input.evidence.nativeTurnId);
        if (state.captureUserOnly > 0) {
          state.captureUserOnly--;
          const users = local.filter(message => message.role === 'user');
          return {
            summary: summary(),
            messages: users,
            ...(users[0] ? { userMessageId: users[0].id } : {}),
          };
        }
        const localIds = new Set(local.map(message => message.id));
        const hasForeign = state.messages.some(message => !known.has(message.id) && !localIds.has(message.id));
        const capturedMessages = local.map(({ turnId: _turnId, ...message }) => message);
        const userMessageId = capturedMessages.find(message => message.role === 'user')?.id;
        return {
          summary: summary(),
          messages: capturedMessages,
          ...(userMessageId ? { userMessageId } : {}),
          ...(local.length && !hasForeign
            ? { sourceRevision: state.captureRevision || state.revision } : {}),
        };
      },
    },
    async run(request, callbacks) {
      state.runCalls++;
      state.seenRequests.push(request);
      callbacks.bind(request.externalSessionId || 'new-thread');
      const turnId = `turn-local-${state.runCalls}`;
      if (state.interruptRun === 'before-delivery') {
        callbacks.sourceEvidence?.({ externalSessionId: 'source-thread-1', nativeTurnId: turnId });
        throw new Error('模拟发送前断线');
      }
      callbacks.sourceEvidence?.({ externalSessionId: 'source-thread-1', nativeTurnId: turnId });
      callbacks.delivered?.();
      state.delivered = true;
      if (state.streamText) callbacks.emit('text_delta', { delta: state.streamText });
      if (state.recordRunMessages) {
        const timestamp = `2026-12-17T11:${String(state.runCalls).padStart(2, '0')}:00.000Z`;
        state.latestTurnId = turnId;
        const assistants = state.assistantSegments.length
          ? state.assistantSegments.map((content, index) => ({
            id: `local-${state.runCalls}-assistant-${index + 1}`,
            role: 'assistant',
            content,
            createdAt: timestamp,
            turnId,
          }))
          : [{
            id: `local-${state.runCalls}-assistant`,
            role: 'assistant',
            content: state.replyText,
            createdAt: timestamp,
            turnId,
          }];
        const localMessages = [
          {
            id: `local-${state.runCalls}-user`,
            role: 'user',
            content: [state.promptPrefix, request.input.content].filter(Boolean).join('\n\n'),
            createdAt: timestamp,
            turnId,
          },
          ...assistants,
        ];
        state.messages = [...state.messages, ...localMessages];
        if (state.interleaveExternal) {
          state.messages = [...state.messages, {
            id: 'external-interleaved',
            role: 'user',
            content: '原 CLI 在回读前插入',
            createdAt: timestamp,
            turnId: 'turn-external-interleaved',
          }];
        }
        state.revision = `revision-local-${state.runCalls}`;
        state.updatedAt = timestamp;
        callbacks.sourceEvidence?.({ externalSessionId: 'source-thread-1', nativeTurnId: turnId });
      }
      if (state.interruptRun === 'disconnect') throw new Error('模拟连接断开');
      if (state.interruptRun === 'stop') {
        await new Promise((_, reject) => {
          if (request.signal.aborted) reject(request.signal.reason);
          else request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
        });
      }
      return { externalSessionId: 'source-thread-1', nativeTurnId: turnId };
    },
  };
  return { state, adapter };
}

async function fixture(t, messages, options = {}) {
  const home = mkdtempSync(join(tmpdir(), 'creaone-external-session-home-'));
  const cwd = mkdtempSync(join(tmpdir(), 'creaone-external-session-cwd-'));
  const requestTimeoutMs = options.requestTimeoutMs ?? 15000;
  const source = createSource(cwd, messages);
  if (options.mutate) options.mutate(source.state);
  if (options.beforeStart) await options.beforeStart({ home, cwd, source });
  let runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [source.adapter] });
  let running = true;
  t.after(async () => {
    if (running) await runtime.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });
  const request = async (path, method = 'GET', body) => (await fetch(runtime.config.baseUrl + path, {
    method,
    headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(requestTimeoutMs),
  })).json();
  await request('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath });
  const stop = async () => {
    await runtime.close();
    running = false;
  };
  const start = async () => {
    runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [source.adapter] });
    running = true;
    await request('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath });
  };
  const restart = async () => {
    await stop();
    await start();
  };
  return { home, cwd, source, request, stop, start, restart };
}

function downgradeExternalSessionMessages(home) {
  const database = new DatabaseSync(join(home, 'creaone.sqlite'));
  try {
    database.exec('ALTER TABLE external_session_messages RENAME TO external_session_messages_current');
    database.exec(`CREATE TABLE external_session_messages (
      session_id TEXT NOT NULL, source_item_id TEXT NOT NULL, role TEXT NOT NULL, created_at TEXT,
      origin TEXT NOT NULL DEFAULT 'imported',
      PRIMARY KEY(session_id, source_item_id)
    )`);
    database.exec(`INSERT INTO external_session_messages
      (session_id,source_item_id,role,created_at,origin)
      SELECT session_id,source_item_id,role,created_at,origin
      FROM external_session_messages_current`);
    database.exec('DROP TABLE external_session_messages_current');
  } finally {
    database.close();
  }
}

const baseMessages = [
  { id: 'm1', role: 'user', content: '先检查项目', createdAt: '2026-12-16T08:01:00.000Z' },
  { id: 'm2', role: 'assistant', content: '已经检查完成', createdAt: '2026-12-16T08:02:00.000Z' },
];

const claudeTaskNotification = `<task-notification>
<task-id>task-1</task-id>
<tool-use-id>tool-1</tool-use-id>
<output-file>C:\\Temp\\task-1.output</output-file>
<status>completed</status>
<summary>Background command completed</summary>
</task-notification>`;

test('Claude 内部任务通知保留来源核对，但不进入可见聊天和导入计数', t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-claude-internal-import-'));
  const cwd = mkdtempSync(join(tmpdir(), 'creaone-claude-internal-cwd-'));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });
  const store = new Store(home);
  try {
    const workspace = store.createWorkspace({ name: 'Claude 导入', kind: 'coding', rootPath: cwd });
    const imported = store.importExternalSession({
      sourceHarness: 'claude-code',
      profileKey,
      externalId: 'claude-source-1',
      sourceCwd: realpathSync.native(cwd),
      sourceRevision: 'claude-revision-1',
      complete: true,
      mode: 'history',
      title: 'Claude 导入',
      permissionMode: 'standard',
      sourceUpdatedAt: '2026-12-17T08:00:00.000Z',
      workspaceId: workspace.id,
      receiverVersion: 0,
      messages: [
        { id: 'u1', role: 'user', content: '请修复这个问题', createdAt: '2026-12-17T08:01:00.000Z' },
        { id: 'n1', role: 'user', content: claudeTaskNotification, createdAt: '2026-12-17T08:02:00.000Z' },
        { id: 'n2', role: 'assistant', content: claudeTaskNotification, createdAt: '2026-12-17T08:03:00.000Z' },
        { id: 'a1', role: 'assistant', content: '已经修复并验证', createdAt: '2026-12-17T08:04:00.000Z' },
      ],
    });
    assert.equal(imported.importedMessages, 2);
    assert.equal(imported.totalImported, 2);
    assert.deepEqual(store.events(imported.sessionId).map(event => event.payload.content), [
      '请修复这个问题',
      '已经修复并验证',
    ]);
    const records = store.externalSessionMessageRecords(imported.sessionId);
    assert.equal(records.get('n1')?.origin, 'internal');
    assert.equal(records.get('n1')?.bodySynced, true);
    assert.equal(records.get('n1')?.eventId, undefined);
    assert.equal(records.get('n2')?.origin, 'internal');
    assert.equal(records.get('n2')?.eventId, undefined);
  } finally {
    store.close();
  }
});

test('Claude 导入预览不显示内部任务通知', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-claude-internal-preview-'));
  const cwd = mkdtempSync(join(tmpdir(), 'creaone-claude-internal-preview-cwd-'));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });
  const store = new Store(home);
  try {
    const summary = {
      harnessId: 'claude-code',
      profileKey,
      externalId: 'claude-preview',
      title: 'Claude 预览',
      cwd: realpathSync.native(cwd),
      cwdAvailable: true,
      source: 'Claude Code',
      updatedAt: '2026-12-17T08:00:00.000Z',
      active: null,
    };
    const source = {
      harnessId: 'claude-code',
      async read() {
        return {
          summary,
          profileLabel: 'Claude Code（预览测试）',
          sourceRevision: 'claude-preview-revision',
          messages: [
            { id: 'u1', role: 'user', content: '请检查问题' },
            { id: 'n1', role: 'user', content: claudeTaskNotification },
            { id: 'a1', role: 'assistant', content: '检查完成' },
          ],
        };
      },
    };
    const sessions = new ExternalSessions({
      store,
      registry: { get: () => ({ externalSessions: source }) },
      signal: new AbortController().signal,
    });
    const preview = await sessions.preview({
      harnessId: 'claude-code',
      profileKey,
      externalId: 'claude-preview',
    });
    assert.deepEqual(preview.messages.map(message => message.content), ['请检查问题', '检查完成']);
  } finally {
    store.close();
  }
});

test('Claude 内部任务通知不占用可见消息的导入额度', { timeout: 30000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-claude-internal-capacity-'));
  const cwd = mkdtempSync(join(tmpdir(), 'creaone-claude-internal-capacity-cwd-'));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });
  const store = new Store(home);
  try {
    const workspace = store.createWorkspace({ name: 'Claude 额度', kind: 'coding', rootPath: cwd });
    const summary = {
      harnessId: 'claude-code',
      profileKey,
      externalId: 'claude-capacity',
      title: 'Claude 额度',
      cwd: realpathSync.native(cwd),
      cwdAvailable: true,
      source: 'Claude Code',
      updatedAt: '2026-12-17T08:00:00.000Z',
      active: null,
    };
    const messages = [
      ...Array.from({ length: 2001 }, (_, index) => ({
        id: `internal-${index}`,
        role: index % 2 ? 'assistant' : 'user',
        content: claudeTaskNotification.replaceAll('task-1', `task-${index}`),
      })),
      { id: 'u-last', role: 'user', content: '尾部的真实问题' },
      { id: 'a-last', role: 'assistant', content: '尾部的真实回答' },
    ];
    const source = {
      harnessId: 'claude-code',
      async read(_config, input) {
        const offset = input.cursor ? Number(input.cursor) : 0;
        const page = messages.slice(offset, offset + input.limit);
        const next = offset + page.length;
        return {
          summary,
          profileLabel: 'Claude Code（额度测试）',
          sourceRevision: 'claude-capacity-revision',
          messages: page,
          ...(next < messages.length ? { nextCursor: String(next) } : {}),
        };
      },
    };
    const sessions = new ExternalSessions({
      store,
      registry: { get: () => ({ externalSessions: source }) },
      signal: new AbortController().signal,
    });
    const imported = await sessions.import({
      harnessId: 'claude-code',
      profileKey,
      externalId: 'claude-capacity',
      mode: 'history',
      workspaceId: workspace.id,
    });
    assert.equal(imported.importedMessages, 2);
    assert.deepEqual(
      store.events(imported.session.id).map(event => event.payload.content),
      ['尾部的真实问题', '尾部的真实回答'],
    );
  } finally {
    store.close();
  }
});

test('旧版已导入的 Claude 任务通知升级后从聊天事件移除并保留来源记录', t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-claude-internal-upgrade-'));
  const cwd = mkdtempSync(join(tmpdir(), 'creaone-claude-internal-upgrade-cwd-'));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });
  const initial = new Store(home);
  let sessionId;
  let internalEventId;
  let normalEventId;
  try {
    const workspace = initial.createWorkspace({ name: '升级测试', kind: 'coding', rootPath: cwd });
    const session = initial.createSession({ workspaceId: workspace.id, title: '升级测试' });
    sessionId = session.id;
    const importSource = {
      harnessId: 'claude-code', profileKey, externalId: 'legacy-claude',
      sourceItemId: 'legacy-internal',
    };
    internalEventId = initial.append(sessionId, 'user', 'user_message', {
      content: claudeTaskNotification, imported: true, importSource,
    });
    normalEventId = initial.append(sessionId, 'assistant', 'assistant_message', {
      content: `解释如下：\n${claudeTaskNotification}`, imported: true,
      importSource: { ...importSource, sourceItemId: 'legacy-normal' },
    });
    const insert = initial.db.prepare(`INSERT INTO external_session_messages
      (session_id,source_item_id,role,origin,content,body_synced,event_id)
      VALUES (?,?,?,?,?,1,?)`);
    insert.run(sessionId, 'legacy-internal', 'user', 'imported', claudeTaskNotification, internalEventId);
    insert.run(sessionId, 'legacy-normal', 'assistant', 'imported',
      `解释如下：\n${claudeTaskNotification}`, normalEventId);
  } finally {
    initial.close();
  }

  const upgraded = new Store(home);
  try {
    assert.deepEqual(upgraded.events(sessionId).map(event => event.id), [normalEventId]);
    const internal = upgraded.externalSessionMessageRecords(sessionId).get('legacy-internal');
    assert.equal(internal?.origin, 'internal');
    assert.equal(internal?.eventId, undefined);
    assert.equal(internal?.content, claudeTaskNotification);
    assert.equal(upgraded.externalSessionMessageRecords(sessionId).get('legacy-normal')?.eventId, normalEventId);
  } finally {
    upgraded.close();
  }
});

test('旧库来源消息表升级后保留已导入与本地续聊记录，不重复导入旧消息', t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-external-session-migration-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const old = new DatabaseSync(join(home, 'creaone.sqlite'));
  old.exec(`CREATE TABLE external_session_messages (
    session_id TEXT NOT NULL, source_item_id TEXT NOT NULL, role TEXT NOT NULL, created_at TEXT,
    origin TEXT NOT NULL DEFAULT 'imported',
    PRIMARY KEY(session_id, source_item_id)
  )`);
  old.prepare('INSERT INTO external_session_messages(session_id,source_item_id,role,created_at,origin) VALUES (?,?,?,?,?)')
    .run('old-session', 'old-imported', 'user', '2026-12-17T08:00:00.000Z', 'imported');
  old.prepare('INSERT INTO external_session_messages(session_id,source_item_id,role,created_at,origin) VALUES (?,?,?,?,?)')
    .run('old-session', 'old-local', 'assistant', '2026-12-17T08:01:00.000Z', 'local');
  old.close();

  const store = new Store(home);
  try {
    const rows = store.db.prepare('SELECT source_item_id AS id,origin,body_synced AS bodySynced ' +
      'FROM external_session_messages ORDER BY source_item_id').all();
    assert.deepEqual(rows.map(row => ({ ...row })), [
      { id: 'old-imported', origin: 'imported', bodySynced: 1 },
      { id: 'old-local', origin: 'local', bodySynced: 0 },
    ]);
    assert.equal(store.externalSessionImportedMessageIds('old-session').has('old-imported'), true);
    assert.equal(store.externalSessionSyncedMessageIds('old-session').has('old-local'), false);
  } finally {
    store.close();
  }
});

test('删除导入会话时同步清理来源扫描缓存，不留下正文副本', t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-external-scan-delete-'));
  const cwd = mkdtempSync(join(tmpdir(), 'creaone-external-scan-delete-cwd-'));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });
  const store = new Store(home);
  try {
    const workspace = store.createWorkspace({ name: '扫描缓存', kind: 'coding', rootPath: cwd });
    const session = store.createSession({ workspaceId: workspace.id });
    const timestamp = '2026-12-17T08:00:00.000Z';
    store.run(`INSERT INTO external_session_imports
      (session_id,source_harness,source_profile_key,source_external_id,source_cwd,source_revision,
       imported_through,imported_count,resume_bound,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    session.id, 'codex', profileKey, 'scan-delete', cwd, 'revision-1', null, 1, 1, timestamp, timestamp);
    store.saveExternalSessionScan('codex', profileKey, 'scan-delete', {
      sourceRevision: 'revision-1',
      sourceUpdatedAt: timestamp,
      messages: [{ id: 'm1', role: 'user', content: '仅用于验证删除清理' }],
    });
    assert.ok(store.get(`SELECT 1 AS present FROM external_session_scans
      WHERE source_harness='codex' AND source_profile_key=? AND source_external_id='scan-delete'`, profileKey));
    store.deleteSession(session.id);
    assert.equal(store.get(`SELECT 1 AS present FROM external_session_scans
      WHERE source_harness='codex' AND source_profile_key=? AND source_external_id='scan-delete'`, profileKey), undefined);
    assert.equal(store.get(`SELECT 1 AS present FROM external_session_scan_items
      WHERE source_harness='codex' AND source_profile_key=? AND source_external_id='scan-delete'`, profileKey), undefined);
  } finally {
    store.close();
  }
});

test('外部会话列表和预览只读，历史导入不绑定原线程也不写任务统计', { timeout: 30000 }, async t => {
  const { cwd, source, request } = await fixture(t, baseMessages);
  const listed = await request('/external-sessions?harnessId=codex&limit=10');
  assert.equal(listed.code, 0, listed.message);
  assert.equal(listed.data.sessions.length, 1);
  assert.equal(listed.data.sessions[0].externalId, 'source-thread-1');
  assert.equal(source.state.listCalls, 1);
  assert.equal(source.state.runCalls, 0);

  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const preview = await request('/external-sessions/preview', 'POST', { ...ref, limit: 10 });
  assert.equal(preview.code, 0, preview.message);
  assert.equal(preview.data.canResume, true);
  assert.equal(preview.data.messages.length, 2);
  assert.equal(source.state.runCalls, 0);

  const imported = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'history', createWorkspace: true,
  });
  assert.equal(imported.code, 0, imported.message);
  assert.equal(imported.data.createdWorkspace, true);
  assert.equal(imported.data.workspace.rootPath, realpathSync.native(cwd));
  assert.equal(imported.data.session.activeHarness, 'creaone-native');
  assert.equal(imported.data.resumeBound, false);
  assert.equal(imported.data.totalImported, 2);
  assert.equal(source.state.runCalls, 0);

  const sessionId = imported.data.session.id;
  const history = await request(`/sessions/${sessionId}/history`);
  assert.equal(history.code, 0, history.message);
  const importedEvents = history.data.events.filter(event => event.payload.imported === true);
  assert.deepEqual(importedEvents.map(event => [event.role, event.payload.content]), [
    ['user', '先检查项目'],
    ['assistant', '已经检查完成'],
  ]);
  assert.equal(importedEvents[0].createdAt, '2026-12-16T08:01:00.000Z');
  assert.equal(importedEvents[0].payload.importSource.harnessId, 'codex');
  assert.equal(history.data.events.some(event => event.type === 'turn_started'), false);

  const sessions = await request('/sessions');
  const stored = sessions.data.find(session => session.id === sessionId);
  assert.equal(stored.stats.rounds, 0);
  assert.equal(stored.stats.totalTokens, 0);
  assert.deepEqual((await request(`/sessions/${sessionId}/usage`)).data, []);

  const options = await request(`/sessions/${sessionId}/handoff-options`);
  assert.notEqual(options.data.find(option => option.harnessId === 'codex').mode, 'resume');

  source.state.messages = [...source.state.messages, {
    id: 'm3', role: 'user', content: '外部新增一条', createdAt: '2026-12-17T09:00:00.000Z',
  }];
  source.state.revision = 'revision-2';
  source.state.updatedAt = '2026-12-17T09:00:00.000Z';
  const repeated = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'history', workspaceId: imported.data.workspace.id,
  });
  assert.equal(repeated.code, 0, repeated.message);
  assert.equal(repeated.data.createdSession, false);
  assert.equal(repeated.data.importedMessages, 1);
  assert.equal(repeated.data.totalImported, 3);
  const after = await request(`/sessions/${sessionId}/history`);
  assert.equal(after.data.events.filter(event => event.payload.imported === true).length, 3);
});

test('继续原会话绑定原 ID，不重发旧历史，并在源时间线变化后停止发送', { timeout: 30000 }, async t => {
  const { cwd, source, request } = await fixture(t, baseMessages);
  const workspace = await request('/workspaces', 'POST', { name: '导入项目', kind: 'coding', rootPath: cwd });
  assert.equal(workspace.code, 0, workspace.message);
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const imported = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(imported.code, 0, imported.message);
  assert.equal(imported.data.resumeBound, true);
  assert.equal(imported.data.session.activeHarness, 'codex');
  assert.equal(source.state.runCalls, 0);

  const first = await request(`/sessions/${imported.data.session.id}/messages`, 'POST', { content: '继续处理' });
  assert.equal(first.code, 0, first.message);
  for (let attempt = 0; attempt < 100 && source.state.runCalls < 1; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(source.state.runCalls, 1);
  assert.equal(source.state.seenRequests[0].externalSessionId, 'source-thread-1');
  assert.equal(source.state.seenRequests[0].handoffPrefix, undefined);
  await waitTurnSettled(request, imported.data.session.id);

  source.state.revision = 'revision-external-change';
  source.state.messages = [...source.state.messages, {
    id: 'external-new', role: 'user', content: '原窗口里新增', createdAt: '2026-12-17T10:00:00.000Z',
  }];
  const rejected = await request(`/sessions/${imported.data.session.id}/messages`, 'POST', { content: '再继续' });
  assert.equal(rejected.code, 40901);
  assert.match(rejected.message, /源会话在导入后已有变化/u);
  assert.equal(source.state.runCalls, 1);
  const history = await request(`/sessions/${imported.data.session.id}/history`);
  assert.equal(history.data.events.filter(event => event.type === 'user_message').length, 2);
});

test('续接必须使用有真实目录且与来源 cwd 一致的编码工作区', { timeout: 30000 }, async t => {
  const { source, request } = await fixture(t, baseMessages);
  const workspaces = (await request('/workspaces')).data;
  const personal = workspaces.find(workspace => workspace.kind !== 'coding' || !workspace.rootPath);
  assert.ok(personal, '缺少无根目录的个人空间');
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };

  const resume = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: personal.id,
  });
  assert.equal(resume.code, 40901);
  assert.match(resume.message, /工作目录与所选工作区不一致/u);
  assert.equal(source.state.runCalls, 0);

  const history = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'history', workspaceId: personal.id,
  });
  assert.equal(history.code, 0, history.message);
  assert.equal(history.data.resumeBound, false);
});

test('首次导入可在同一步登记原目录并继续原会话', { timeout: 30000 }, async t => {
  const { cwd, source, request } = await fixture(t, baseMessages);
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const preview = await request('/external-sessions/preview', 'POST', { ...ref, limit: 10 });
  assert.equal(preview.code, 0, preview.message);
  assert.equal(preview.data.matchedWorkspaceId, undefined);
  assert.ok(preview.data.warnings.some(warning => /原目录尚未登记为工作区/u.test(warning)));

  const imported = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', createWorkspace: true,
  });
  assert.equal(imported.code, 0, imported.message);
  assert.equal(imported.data.createdWorkspace, true);
  assert.equal(imported.data.workspace.kind, 'coding');
  assert.equal(imported.data.workspace.rootPath, realpathSync.native(cwd));
  assert.equal(imported.data.resumeBound, true);
  assert.equal(imported.data.session.activeHarness, 'codex');
  assert.equal(source.state.runCalls, 0);
});

test('续聊只登记本次原生轮次，回读前交错的另一窗口消息仍会在后续同步补入', { timeout: 30000 }, async t => {
  const { cwd, source, request } = await fixture(t, baseMessages, {
    mutate(state) {
      state.recordRunMessages = true;
      state.interleaveExternal = true;
    },
  });
  const workspace = await request('/workspaces', 'POST', { name: '续聊去重项目', kind: 'coding', rootPath: cwd });
  assert.equal(workspace.code, 0, workspace.message);
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const imported = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(imported.code, 0, imported.message);
  const sessionId = imported.data.session.id;

  const sent = await request(`/sessions/${sessionId}/messages`, 'POST', { content: '在 CreaOne 里续聊' });
  assert.equal(sent.code, 0, sent.message);
  for (let attempt = 0; attempt < 100 && source.state.captureCalls === 0; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(source.state.runCalls, 1);
  assert.equal(source.state.captureCalls, 1);
  assert.equal(source.state.messages.length, 5);
  await waitTurnSettled(request, sessionId);

  const synchronized = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(synchronized.code, 0, synchronized.message);
  assert.equal(synchronized.data.importedMessages, 1);
  assert.equal(synchronized.data.totalImported, 3);

  const history = await request(`/sessions/${sessionId}/history`);
  const importedHistory = history.data.events.filter(event => event.payload.imported === true);
  assert.deepEqual(importedHistory.map(event => event.payload.content), [
    '先检查项目',
    '已经检查完成',
    '原 CLI 在回读前插入',
  ]);
  assert.equal(history.data.events.filter(event =>
    event.type === 'user_message' && event.payload.content === '在 CreaOne 里续聊').length, 1);
  assert.equal(history.data.events.filter(event =>
    event.type === 'assistant_message' && event.payload.content === '已继续').length, 1);
});

test('续聊提问带系统前缀时仍按原生用户消息 ID 关联，后续同步只补外部新增', { timeout: 30000 }, async t => {
  const prefix = 'Codex 系统提示\n\n只在当前线程生效的规则';
  const { cwd, source, request } = await fixture(t, baseMessages, {
    mutate(state) {
      state.recordRunMessages = true;
      state.promptPrefix = prefix;
    },
  });
  const workspace = await request('/workspaces', 'POST', {
    name: '带前缀续聊项目', kind: 'coding', rootPath: cwd,
  });
  assert.equal(workspace.code, 0, workspace.message);
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const imported = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(imported.code, 0, imported.message);
  const sessionId = imported.data.session.id;

  const sent = await request(`/sessions/${sessionId}/messages`, 'POST', { content: '在 CreaOne 里继续处理' });
  assert.equal(sent.code, 0, sent.message);
  for (let attempt = 0; attempt < 100; attempt++) {
    const history = await request(`/sessions/${sessionId}/history`);
    if (source.state.captureCalls > 0 &&
        history.data.events.some(event => event.type === 'turn_completed')) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(source.state.captureCalls, 1);
  assert.ok(source.state.messages.some(message =>
    message.turnId?.startsWith('turn-local-') && message.content === prefix + '\n\n在 CreaOne 里继续处理'));

  source.state.messages.push({
    id: 'external-after-local',
    role: 'user',
    content: '原 CLI 随后只新增这一条',
    createdAt: '2026-12-17T12:00:00.000Z',
    turnId: 'turn-external-after-local',
  });
  source.state.revision = 'revision-external-after-local';
  source.state.updatedAt = '2026-12-17T12:00:00.000Z';

  const synchronized = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(synchronized.code, 0, synchronized.message);
  const history = await request(`/sessions/${sessionId}/history`);
  const importedContents = history.data.events
    .filter(event => event.payload.imported === true)
    .map(event => event.payload.content);
  assert.equal(synchronized.data.importedMessages, 1, JSON.stringify(importedContents));
  assert.equal(synchronized.data.totalImported, 3);
  assert.deepEqual(importedContents, [
    '先检查项目',
    '已经检查完成',
    '原 CLI 随后只新增这一条',
  ], JSON.stringify(importedContents));
  assert.equal(history.data.events.filter(event =>
    event.type === 'user_message' && event.payload.content === '在 CreaOne 里继续处理').length, 1);
  assert.equal(history.data.events.some(event => event.payload.content?.includes(prefix)), false);

  const repeated = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(repeated.code, 0, repeated.message);
  assert.equal(repeated.data.importedMessages, 0);
});

test('原线程没有并发变化时推进到本次精确轮次版本，下一条可直接续聊', { timeout: 30000 }, async t => {
  const { cwd, source, request } = await fixture(t, baseMessages, {
    mutate(state) { state.recordRunMessages = true; },
  });
  const workspace = await request('/workspaces', 'POST', { name: '连续续聊项目', kind: 'coding', rootPath: cwd });
  assert.equal(workspace.code, 0, workspace.message);
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const imported = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(imported.code, 0, imported.message);
  const sessionId = imported.data.session.id;

  const first = await request(`/sessions/${sessionId}/messages`, 'POST', { content: '第一条续聊' });
  assert.equal(first.code, 0, first.message);
  for (let attempt = 0; attempt < 100 && source.state.captureCalls === 0; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(source.state.captureCalls, 1);
  await waitTurnSettled(request, sessionId);

  const second = await request(`/sessions/${sessionId}/messages`, 'POST', { content: '第二条续聊' });
  assert.equal(second.code, 0, second.message);
  for (let attempt = 0; attempt < 100 && source.state.runCalls < 2; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(source.state.runCalls, 2);
});

test('送达后停止或断线仍登记已落盘的本轮消息，后续同步只补外部新增', { timeout: 30000 }, async t => {
  for (const mode of ['stop', 'disconnect']) {
    const { cwd, source, request } = await fixture(t, baseMessages, {
      mutate(state) {
        state.recordRunMessages = true;
        state.interruptRun = mode;
      },
    });
    const workspace = await request('/workspaces', 'POST', {
      name: mode === 'stop' ? '停止后同步项目' : '断线后同步项目',
      kind: 'coding',
      rootPath: cwd,
    });
    assert.equal(workspace.code, 0, workspace.message);
    const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
    const imported = await request('/external-sessions/import', 'POST', {
      ...ref, mode: 'resume', workspaceId: workspace.data.id,
    });
    assert.equal(imported.code, 0, imported.message);
    const sessionId = imported.data.session.id;

    const sent = await request(`/sessions/${sessionId}/messages`, 'POST', { content: `${mode} 后发送` });
    assert.equal(sent.code, 0, sent.message);
    if (mode === 'stop') {
      for (let attempt = 0; attempt < 100 && !source.state.delivered; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.equal(source.state.delivered, true);
      assert.equal((await request(`/sessions/${sessionId}/abort`, 'POST', {})).data.aborted, true);
    }
    for (let attempt = 0; attempt < 100 && source.state.captureCalls === 0; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(source.state.captureCalls, 1);
    for (let attempt = 0; attempt < 100; attempt++) {
      const history = await request(`/sessions/${sessionId}/history`);
      if (history.data.events.some(event => event.type === 'turn_error' || event.type === 'turn_completed')) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }

    source.state.messages = [...source.state.messages, {
      id: `external-after-${mode}`,
      role: 'user',
      content: `${mode} 后原 CLI 新增`,
      createdAt: '2026-12-17T12:00:00.000Z',
    }];
    source.state.revision = `revision-external-after-${mode}`;
    source.state.updatedAt = '2026-12-17T12:00:00.000Z';
    const blocked = await request(`/sessions/${sessionId}/messages`, 'POST', { content: '继续前先同步' });
    assert.equal(blocked.code, 40901);

    const synchronized = await request('/external-sessions/import', 'POST', {
      ...ref, mode: 'resume', workspaceId: workspace.data.id,
    });
    assert.equal(synchronized.code, 0, synchronized.message);
    assert.equal(synchronized.data.importedMessages, 1);
    assert.equal(synchronized.data.totalImported, 3);
    const history = await request(`/sessions/${sessionId}/history`);
    const importedHistory = history.data.events.filter(event => event.payload.imported === true);
    assert.deepEqual(importedHistory.map(event => event.payload.content), [
      '先检查项目',
      '已经检查完成',
      `${mode} 后原 CLI 新增`,
    ]);
    assert.equal(history.data.events.filter(event =>
      event.type === 'user_message' && event.payload.content === `${mode} 后发送`).length, 1);
    assert.equal(history.data.events.filter(event =>
      event.type === 'assistant_message' && event.payload.content === '已继续').length, 1);
  }
});

test('发送前断线即使拿到候选轮次 ID 也不会登记为本地消息', { timeout: 30000 }, async t => {
  const { cwd, source, request } = await fixture(t, baseMessages, {
    mutate(state) { state.interruptRun = 'before-delivery'; },
  });
  const workspace = await request('/workspaces', 'POST', { name: '发送前断线项目', kind: 'coding', rootPath: cwd });
  assert.equal(workspace.code, 0, workspace.message);
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const imported = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(imported.code, 0, imported.message);
  const sessionId = imported.data.session.id;
  const sent = await request(`/sessions/${sessionId}/messages`, 'POST', { content: '尚未送达' });
  assert.equal(sent.code, 0, sent.message);
  for (let attempt = 0; attempt < 100 && source.state.runCalls < 1; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  for (let attempt = 0; attempt < 100; attempt++) {
    const history = await request(`/sessions/${sessionId}/history`);
    if (history.data.events.some(event => event.type === 'turn_error')) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(source.state.runCalls, 1);
  assert.equal(source.state.captureCalls, 0);
  const synchronized = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(synchronized.code, 0, synchronized.message);
  assert.equal(synchronized.data.importedMessages, 0);
  assert.equal(synchronized.data.totalImported, 2);
});

test('已绑定会话可同步追加历史并恢复续接，历史被改写时保留本地内容并拒绝', { timeout: 30000 }, async t => {
  const { cwd, source, request } = await fixture(t, baseMessages, {
    mutate(state) { state.recordRunMessages = true; },
  });
  const workspace = await request('/workspaces', 'POST', { name: '同步续接项目', kind: 'coding', rootPath: cwd });
  assert.equal(workspace.code, 0, workspace.message);
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const imported = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(imported.code, 0, imported.message);
  assert.equal(imported.data.resumeBound, true);
  const sessionId = imported.data.session.id;

  source.state.messages = [...source.state.messages, {
    id: 'm3', role: 'user', content: '原窗口新增一条', createdAt: '2026-12-17T10:00:00.000Z',
  }];
  source.state.revision = 'revision-2';
  const blocked = await request(`/sessions/${sessionId}/messages`, 'POST', { content: '暂时不能直接续接' });
  assert.equal(blocked.code, 40901);
  assert.match(blocked.message, /源会话在导入后已有变化/u);
  assert.equal(source.state.runCalls, 0);

  const synchronized = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(synchronized.code, 0, synchronized.message);
  assert.equal(synchronized.data.session.id, sessionId);
  assert.equal(synchronized.data.createdSession, false);
  assert.equal(synchronized.data.importedMessages, 1);
  assert.equal(synchronized.data.totalImported, 3);
  assert.equal(synchronized.data.resumeBound, true);

  const continued = await request(`/sessions/${sessionId}/messages`, 'POST', { content: '同步后继续' });
  assert.equal(continued.code, 0, continued.message);
  for (let attempt = 0; attempt < 100 && source.state.runCalls < 1; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(source.state.runCalls, 1);
  assert.equal(source.state.seenRequests[0].externalSessionId, 'source-thread-1');
  await waitTurnSettled(request, sessionId);

  source.state.messages[1] = { ...source.state.messages[1], content: '已改写的旧回复' };
  source.state.revision = 'revision-3';
  const rewritten = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(rewritten.code, 40901);
  assert.match(rewritten.message, /改写了?已导入历史/u);
  const history = await request(`/sessions/${sessionId}/history`);
  assert.ok(history.data.events.some(event => event.payload.content === '已经检查完成'));
  assert.equal(source.state.runCalls, 1);
});

test('版本号不变但来源历史缩短时，同步、直接续接和排队的原线程续接都会停止', { timeout: 30000 }, async t => {
  const messages = Array.from({ length: 202 }, (_, index) => ({
    id: `integrity-${index}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `历史正文 ${index}`,
    createdAt: new Date(Date.UTC(2026, 11, 17, 8, 0, index)).toISOString(),
  }));
  const { cwd, source, request } = await fixture(t, messages, {
    mutate(state) { state.pageSize = 100; },
  });
  const workspace = await request('/workspaces', 'POST', {
    name: '完整历史核对项目', kind: 'coding', rootPath: cwd,
  });
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const imported = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(imported.code, 0, imported.message);
  const sessionId = imported.data.session.id;

  // 去掉尾部 3 条，同时刻意保留同一版本号、更新时间与目录。
  source.state.messages = source.state.messages.slice(0, 98);
  const synchronized = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(synchronized.code, 40901);
  assert.match(synchronized.message, /删除或截断了已导入历史/u);

  // 恢复首屏边界后改写第二页中段：只核对首屏或只相信版本号都会漏掉这次变化。
  source.state.messages = messages.map((message, index) =>
    index === 151 ? { ...message, content: '第二页中段已被改写' } : message);
  const rewritten = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(rewritten.code, 40901);
  assert.match(rewritten.message, /改写已导入历史/u);

  const direct = await request(`/sessions/${sessionId}/messages`, 'POST', { content: '不能直接续接' });
  assert.equal(direct.code, 40901);
  assert.match(direct.message, /历史与已导入记录不一致/u);
  assert.equal(source.state.runCalls, 0);

  const queued = await request(`/sessions/${sessionId}/queue`, 'POST', { content: '排队也不能续接' });
  assert.equal(queued.code, 0, queued.message);
  const resumed = await request(`/sessions/${sessionId}/queue`, 'PATCH', {
    revision: queued.data.revision, op: 'resume',
  });
  assert.equal(resumed.code, 0, resumed.message);
  let queue;
  for (let attempt = 0; attempt < 100; attempt++) {
    queue = (await request(`/sessions/${sessionId}/queue`)).data;
    if (queue.paused) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.match(queue.paused ?? '', /历史与已导入记录不一致/u);
  assert.equal(queue.items.length, 1);
  assert.equal(source.state.runCalls, 0);
});

test('原会话运行中只允许历史导入，续接会被拒绝', { timeout: 30000 }, async t => {
  const { cwd, source, request } = await fixture(t, baseMessages, {
    mutate(state) { state.active = true; },
  });
  const workspace = await request('/workspaces', 'POST', { name: '运行中项目', kind: 'coding', rootPath: cwd });
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const preview = await request('/external-sessions/preview', 'POST', { ...ref, limit: 10 });
  assert.equal(preview.code, 0, preview.message);
  assert.equal(preview.data.canResume, false);
  assert.match(preview.data.resumeReason, /仍在运行/u);

  const resume = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(resume.code, 40901);
  assert.equal(source.state.runCalls, 0);

  const history = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'history', workspaceId: workspace.data.id,
  });
  assert.equal(history.code, 0, history.message);
  assert.equal(history.data.resumeBound, false);
  assert.equal(history.data.totalImported, 2);
});

test('导入会话默认使用原生模型配置，不静默套用引擎默认共享连接', { timeout: 30000 }, async t => {
  const { cwd, source, request } = await fixture(t, baseMessages);
  const workspace = await request('/workspaces', 'POST', { name: '原生模型项目', kind: 'coding', rootPath: cwd });
  await request('/harnesses/codex/config', 'PATCH', {
    executablePath: process.execPath,
    sharedConnectionId: 'shared-default',
    sharedModelId: 'shared-model',
  });
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const imported = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(imported.code, 0, imported.message);
  const sent = await request(`/sessions/${imported.data.session.id}/messages`, 'POST', { content: '原生继续' });
  assert.equal(sent.code, 0, sent.message);
  for (let attempt = 0; attempt < 100 && source.state.runCalls < 1; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(source.state.runCalls, 1);
  assert.equal(source.state.seenRequests[0].providerId, undefined);
  assert.equal(source.state.seenRequests[0].modelRoute, undefined);
});

test('源会话删除已导入历史时保留本地内容并拒绝静默续接', { timeout: 30000 }, async t => {
  const { cwd, source, request } = await fixture(t, baseMessages);
  const workspace = await request('/workspaces', 'POST', { name: '截断保护项目', kind: 'coding', rootPath: cwd });
  assert.equal(workspace.code, 0, workspace.message);
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const imported = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'history', workspaceId: workspace.data.id,
  });
  assert.equal(imported.code, 0, imported.message);

  source.state.messages = [baseMessages[0]];
  source.state.revision = 'revision-truncated';
  const rejected = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(rejected.code, 40901);
  assert.match(rejected.message, /删除或截断了已导入历史/u);

  const history = await request(`/sessions/${imported.data.session.id}/history`);
  assert.equal(history.data.events.filter(event => event.payload.imported === true).length, 2);
});

test('来源历史只插入正文换行时拒绝续接，CRLF/LF 等价仍可同步', { timeout: 30000 }, async t => {
  const messages = [
    { id: 'm1', role: 'user', content: '第一行\n第二行', createdAt: '2026-12-16T08:01:00.000Z' },
    { id: 'm2', role: 'assistant', content: '已经检查完成', createdAt: '2026-12-16T08:02:00.000Z' },
  ];
  const { cwd, source, request } = await fixture(t, messages);
  const workspace = await request('/workspaces', 'POST', { name: '换行完整性项目', kind: 'coding', rootPath: cwd });
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const imported = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(imported.code, 0, imported.message);

  source.state.messages[0].content = '第一行\r\n第二行';
  source.state.revision = 'revision-crlf';
  const equivalent = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(equivalent.code, 0, equivalent.message);
  assert.equal(equivalent.data.importedMessages, 0);

  source.state.messages[0].content = '第一行\n\n第二行';
  source.state.revision = 'revision-extra-line';
  const rejected = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(rejected.code, 40901);
  assert.match(rejected.message, /改写已导入历史/u);

  const sent = await request(`/sessions/${imported.data.session.id}/messages`, 'POST', { content: '不应继续原线程' });
  assert.equal(sent.code, 40901);
  assert.equal(source.state.runCalls, 0);
  const history = await request(`/sessions/${imported.data.session.id}/history`);
  assert.equal(history.data.events.find(event =>
    event.payload.importSource?.sourceItemId === 'm1')?.payload.content, '第一行\n第二行');
});

test('续接所需历史分页未完成时保持内置占位，源会话新增后重扫去重，补齐后再绑定原线程', { timeout: 30000 }, async t => {
  const messages = Array.from({ length: 2_001 }, (_, index) => ({
    id: `bulk-${index}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `消息 ${index}`,
    createdAt: new Date(Date.UTC(2026, 11, 16, 8, 0, index)).toISOString(),
  }));
  const { cwd, source, request } = await fixture(t, messages);
  const workspace = await request('/workspaces', 'POST', { name: '分页导入项目', kind: 'coding', rootPath: cwd });
  assert.equal(workspace.code, 0, workspace.message);
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };

  const first = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(first.code, 0, first.message);
  assert.equal(first.data.importedMessages, 2_000);
  assert.equal(first.data.truncated, true);
  assert.equal(first.data.nextCursor, '0');
  assert.equal(first.data.resumeBound, false);
  assert.equal(first.data.session.activeHarness, 'creaone-native');

  source.state.messages = [...source.state.messages, {
    id: 'late-message',
    role: 'user',
    content: '导入期间新增的一条',
    createdAt: '2026-12-17T09:00:00.000Z',
  }];
  source.state.revision = 'revision-2';
  const continued = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(continued.code, 0, continued.message);
  assert.equal(continued.data.importedMessages, 2);
  assert.equal(continued.data.totalImported, 2_002);
  assert.equal(continued.data.truncated, false);
  assert.equal(continued.data.resumeBound, true);
  assert.equal(continued.data.session.activeHarness, 'codex');

  source.state.messages = [...source.state.messages, ...Array.from({ length: 2_001 }, (_, index) => ({
    id: `late-bulk-${index}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `后续消息 ${index}`,
    createdAt: new Date(Date.UTC(2026, 11, 18, 8, 0, index)).toISOString(),
  }))];
  source.state.revision = 'revision-3';
  const partialSync = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(partialSync.code, 0, partialSync.message);
  assert.equal(partialSync.data.importedMessages, 2_000);
  assert.equal(partialSync.data.truncated, true);
  assert.equal(partialSync.data.resumeBound, false);
  assert.equal(partialSync.data.session.activeHarness, 'creaone-native');
  const fullySynced = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(fullySynced.code, 0, fullySynced.message);
  assert.equal(fullySynced.data.importedMessages, 1);
  assert.equal(fullySynced.data.totalImported, 4_003);
  assert.equal(fullySynced.data.truncated, false);
  assert.equal(fullySynced.data.resumeBound, true);
  assert.equal(fullySynced.data.session.activeHarness, 'codex');
});

test('排队的原线程续接在源会话变化后暂停队首，不自动循环重试或写入用户消息', { timeout: 30000 }, async t => {
  const { cwd, source, request } = await fixture(t, baseMessages);
  const workspace = await request('/workspaces', 'POST', { name: '队列续接项目', kind: 'coding', rootPath: cwd });
  assert.equal(workspace.code, 0, workspace.message);
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const imported = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(imported.code, 0, imported.message);
  const sessionId = imported.data.session.id;

  source.state.messages = [...source.state.messages, {
    id: 'source-changed', role: 'user', content: '源窗口新增', createdAt: '2026-12-17T10:00:00.000Z',
  }];
  source.state.revision = 'revision-external-change';
  const queued = await request(`/sessions/${sessionId}/queue`, 'POST', { content: '稍后续接' });
  assert.equal(queued.code, 0, queued.message);
  assert.equal(queued.data.items.length, 1);

  const resumed = await request(`/sessions/${sessionId}/queue`, 'PATCH', {
    revision: queued.data.revision, op: 'resume',
  });
  assert.equal(resumed.code, 0, resumed.message);
  let queue;
  for (let attempt = 0; attempt < 100; attempt++) {
    queue = (await request(`/sessions/${sessionId}/queue`)).data;
    if (queue.paused) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.match(queue.paused ?? '', /源会话在导入后已有变化/u);
  assert.equal(queue.items.length, 1);
  assert.equal(source.state.runCalls, 0);
  const history = await request(`/sessions/${sessionId}/history`);
  assert.equal(history.data.events.filter(event => event.type === 'user_message').length, 1);
});

test('队列在导入续接最终核对期间被人工暂停后，不再使用旧队首启动模型', { timeout: 30000 }, async t => {
  const { cwd, source, request } = await fixture(t, baseMessages);
  const workspace = await request('/workspaces', 'POST', { name: '核对期间编辑队列', kind: 'coding', rootPath: cwd });
  assert.equal(workspace.code, 0, workspace.message);
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const imported = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(imported.code, 0, imported.message);
  const sessionId = imported.data.session.id;
  const queued = await request(`/sessions/${sessionId}/queue`, 'POST', { content: '不要用旧队首启动' });
  assert.equal(queued.code, 0, queued.message);

  const holdRead = Promise.withResolvers();
  const beforeRead = source.state.readCalls;
  source.state.readWait = holdRead.promise;
  const resumed = await request(`/sessions/${sessionId}/queue`, 'PATCH', {
    revision: queued.data.revision, op: 'resume',
  });
  assert.equal(resumed.code, 0, resumed.message);
  for (let attempt = 0; attempt < 100 && source.state.readCalls === beforeRead; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(source.state.readCalls > beforeRead);

  const paused = await request(`/sessions/${sessionId}/queue`, 'PATCH', {
    revision: resumed.data.revision, op: 'pause',
  });
  assert.equal(paused.code, 0, paused.message);
  assert.equal(paused.data.paused, '已手动暂停');
  holdRead.resolve();
  await new Promise(resolve => setTimeout(resolve, 50));

  const queue = (await request(`/sessions/${sessionId}/queue`)).data;
  assert.equal(queue.paused, '已手动暂停');
  assert.equal(queue.items.length, 1);
  assert.equal(source.state.runCalls, 0);
  const history = await request(`/sessions/${sessionId}/history`);
  assert.equal(history.data.events.filter(event => event.type === 'user_message').length, 1);
});

test('断线时原线程已落盘但本地缺少或只有部分正文，后续同步按原生 ID 补齐且不重复', { timeout: 30000 }, async t => {
  const cases = [
    { name: '首个文本块前', streamText: '', replyText: '完整回答', imported: 0 },
    { name: '半段回复后', streamText: '前半', replyText: '前半后半', imported: 0 },
    { name: '完整回复后', streamText: '完整回答', replyText: '完整回答', imported: 0 },
  ];
  for (const item of cases) {
    const { cwd, source, request } = await fixture(t, baseMessages, {
      mutate(state) {
        state.recordRunMessages = true;
        state.interruptRun = 'disconnect';
        state.streamText = item.streamText;
        state.replyText = item.replyText;
      },
    });
    const workspace = await request('/workspaces', 'POST', {
      name: item.name, kind: 'coding', rootPath: cwd,
    });
    const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
    const imported = await request('/external-sessions/import', 'POST', {
      ...ref, mode: 'resume', workspaceId: workspace.data.id,
    });
    assert.equal(imported.code, 0, imported.message);
    const sessionId = imported.data.session.id;
    const sent = await request(`/sessions/${sessionId}/messages`, 'POST', { content: item.name + '续聊' });
    assert.equal(sent.code, 0, sent.message);
    for (let attempt = 0; attempt < 100; attempt++) {
      const history = await request(`/sessions/${sessionId}/history`);
      if (history.data.events.some(event => event.type === 'turn_error')) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }

    const synchronized = await request('/external-sessions/import', 'POST', {
      ...ref, mode: 'resume', workspaceId: workspace.data.id,
    });
    assert.equal(synchronized.code, 0, synchronized.message);
    assert.equal(synchronized.data.importedMessages, item.imported, item.name);
    const history = await request(`/sessions/${sessionId}/history`);
    const replies = history.data.events.filter(event =>
      event.type === 'assistant_message' && !event.payload.thinking);
    assert.equal(replies.at(-1)?.payload.content, item.replyText, item.name);
    assert.equal(replies.length, 2, item.name);
    assert.equal(history.data.events.filter(event =>
      event.type === 'user_message' && event.payload.content === item.name + '续聊').length, 1);

    const repeated = await request('/external-sessions/import', 'POST', {
      ...ref, mode: 'resume', workspaceId: workspace.data.id,
    });
    assert.equal(repeated.code, 0, repeated.message);
    assert.equal(repeated.data.importedMessages, 0, item.name);
  }
});

test('收尾回读失败或空结果会持久化待核对轮次，重启后同步不重复导入', { timeout: 30000 }, async t => {
  for (const item of [
    { name: '回读失败', field: 'captureFailures', restart: true },
    { name: '空结果', field: 'captureEmpty', restart: false },
  ]) {
    const { cwd, source, request, restart } = await fixture(t, baseMessages, {
      mutate(state) {
        state.recordRunMessages = true;
        state[item.field] = 1;
      },
    });
    const workspace = await request('/workspaces', 'POST', {
      name: item.name, kind: 'coding', rootPath: cwd,
    });
    const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
    const imported = await request('/external-sessions/import', 'POST', {
      ...ref, mode: 'resume', workspaceId: workspace.data.id,
    });
    const sessionId = imported.data.session.id;
    const sent = await request(`/sessions/${sessionId}/messages`, 'POST', { content: item.name + '续聊' });
    assert.equal(sent.code, 0, sent.message);
    for (let attempt = 0; attempt < 100; attempt++) {
      const history = await request(`/sessions/${sessionId}/history`);
      if (history.data.events.some(event => event.type === 'turn_completed')) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    if (item.restart) await restart();
    const synchronized = await request('/external-sessions/import', 'POST', {
      ...ref, mode: 'resume', workspaceId: workspace.data.id,
    });
    assert.equal(synchronized.code, 0, synchronized.message);
    assert.equal(synchronized.data.importedMessages, 0, item.name);
    const history = await request(`/sessions/${sessionId}/history`);
    assert.equal(history.data.events.filter(event =>
      event.type === 'assistant_message' && event.payload.content === '已继续').length, 1, item.name);
    assert.equal(history.data.events.filter(event =>
      event.type === 'user_message' && event.payload.content === item.name + '续聊').length, 1, item.name);
  }
});

test('发送轮次与同步互斥，停止后只保留一份问答', { timeout: 30000 }, async t => {
  const { cwd, source, request } = await fixture(t, baseMessages, {
    mutate(state) {
      state.recordRunMessages = true;
      state.interruptRun = 'stop';
    },
  });
  const workspace = await request('/workspaces', 'POST', { name: '运行中同步', kind: 'coding', rootPath: cwd });
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const imported = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  const sessionId = imported.data.session.id;
  const sent = await request(`/sessions/${sessionId}/messages`, 'POST', { content: '运行中的续聊' });
  assert.equal(sent.code, 0, sent.message);
  for (let attempt = 0; attempt < 100 && !source.state.delivered; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(source.state.delivered, true);
  const blocked = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(blocked.code, 40901);
  assert.match(blocked.message, /正在发送或同步/u);
  await request(`/sessions/${sessionId}/abort`, 'POST', {});
  for (let attempt = 0; attempt < 100; attempt++) {
    const history = await request(`/sessions/${sessionId}/history`);
    if (history.data.events.some(event => event.type === 'turn_error')) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const synchronized = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(synchronized.code, 0, synchronized.message);
  assert.equal(synchronized.data.importedMessages, 0);
  const history = await request(`/sessions/${sessionId}/history`);
  assert.equal(history.data.events.filter(event =>
    event.type === 'assistant_message' && event.payload.content === '已继续').length, 1);
});

test('同步读取期间拒绝新发送，完成后同一会话可以正常发送', { timeout: 30000 }, async t => {
  const { cwd, source, request } = await fixture(t, baseMessages);
  const workspace = await request('/workspaces', 'POST', { name: '先同步后发送', kind: 'coding', rootPath: cwd });
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const imported = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  const sessionId = imported.data.session.id;
  const holdRead = Promise.withResolvers();
  const before = source.state.readCalls;
  source.state.readWait = holdRead.promise;
  const syncing = request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  for (let attempt = 0; attempt < 100 && source.state.readCalls === before; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(source.state.readCalls > before);
  const blocked = await request(`/sessions/${sessionId}/messages`, 'POST', { content: '同步中不能发送' });
  assert.equal(blocked.code, 40901);
  assert.match(blocked.message, /正在同步原 Agent 历史/u);
  holdRead.resolve();
  assert.equal((await syncing).code, 0);
  const sent = await request(`/sessions/${sessionId}/messages`, 'POST', { content: '同步完成' });
  assert.equal(sent.code, 0, sent.message);
});

test('本地续聊写回的历史被原线程删除后拒绝重新绑定', { timeout: 30000 }, async t => {
  const { cwd, source, request } = await fixture(t, baseMessages, {
    mutate(state) { state.recordRunMessages = true; },
  });
  const workspace = await request('/workspaces', 'POST', { name: '删除续聊历史', kind: 'coding', rootPath: cwd });
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const imported = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  const sessionId = imported.data.session.id;
  const sent = await request(`/sessions/${sessionId}/messages`, 'POST', { content: '会被原线程删除' });
  assert.equal(sent.code, 0, sent.message);
  for (let attempt = 0; attempt < 100 && source.state.messages.length < 4; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  await waitTurnSettled(request, sessionId);
  source.state.messages = source.state.messages.filter(message => !message.turnId?.startsWith('turn-local-'));
  source.state.revision = 'revision-deleted-local';
  const rejected = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(rejected.code, 40901);
  assert.match(rejected.message, /删除或截断了已导入历史/u);
  const history = await request(`/sessions/${sessionId}/history`);
  assert.equal(history.data.events.filter(event =>
    event.type === 'user_message' && event.payload.content === '会被原线程删除').length, 1);
});

test('首次分页后原线程删除旧消息并新增超过一批，连续同步仍拒绝续接', { timeout: 60000 }, async t => {
  const messages = Array.from({ length: 2_001 }, (_, index) => ({
    id: `cut-${index}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `截断测试 ${index}`,
    createdAt: new Date(Date.UTC(2026, 11, 16, 8, 0, index)).toISOString(),
  }));
  const { cwd, source, request } = await fixture(t, messages, { requestTimeoutMs: 30000 });
  const workspace = await request('/workspaces', 'POST', { name: '跨批截断', kind: 'coding', rootPath: cwd });
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const first = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(first.code, 0, first.message);
  source.state.messages = [
    ...source.state.messages.slice(1),
    ...Array.from({ length: 2_001 }, (_, index) => ({
      id: `cross-batch-new-${index}`,
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: `新增 ${index}`,
      createdAt: new Date(Date.UTC(2026, 11, 18, 8, 0, index)).toISOString(),
    })),
  ];
  source.state.revision = 'revision-cross-batch';
  for (let attempt = 0; attempt < 2; attempt++) {
    const rejected = await request('/external-sessions/import', 'POST', {
      ...ref, mode: 'resume', workspaceId: workspace.data.id,
    });
    assert.equal(rejected.code, 40901);
    assert.match(rejected.message, /删除或截断了已导入历史/u);
  }
});

test('最终发送校验发现来源版本变化时不返回 accepted，也不写入用户消息', { timeout: 30000 }, async t => {
  const { cwd, source, request } = await fixture(t, baseMessages);
  const workspace = await request('/workspaces', 'POST', { name: '最终校验', kind: 'coding', rootPath: cwd });
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const imported = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  const sessionId = imported.data.session.id;
  source.state.revisions = [source.state.revision, 'revision-changed-before-final-check'];
  const sent = await request(`/sessions/${sessionId}/messages`, 'POST', { content: '不应成为已接收消息' });
  assert.equal(sent.code, 40901);
  assert.match(sent.message, /源会话在导入后已有变化/u);
  assert.equal(source.state.runCalls, 0);
  const history = await request(`/sessions/${sessionId}/history`);
  assert.equal(history.data.events.filter(event => event.type === 'user_message').length, 1);
  assert.equal(history.data.events.some(event =>
    event.type === 'user_message' && event.payload.content === '不应成为已接收消息'), false);
});

test('待核对轮次遇到来源截断时不会推进版本，直接和排队续接都会保持阻止', { timeout: 30000 }, async t => {
  const { cwd, source, request } = await fixture(t, baseMessages, {
    mutate(state) {
      state.recordRunMessages = true;
      state.captureFailures = 1;
    },
  });
  const workspace = await request('/workspaces', 'POST', {
    name: '待核对截断项目', kind: 'coding', rootPath: cwd,
  });
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const imported = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  const sessionId = imported.data.session.id;
  assert.equal((await request(`/sessions/${sessionId}/messages`, 'POST', { content: '先形成待核对轮次' })).code, 0);
  for (let attempt = 0; attempt < 100; attempt++) {
    const history = await request(`/sessions/${sessionId}/history`);
    if (history.data.events.some(event => event.type === 'turn_completed')) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(source.state.runCalls, 1);

  source.state.messages = source.state.messages.filter(message => message.id !== 'm1');
  source.state.revision = 'revision-truncated-with-pending';
  const rejected = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(rejected.code, 40901);
  assert.match(rejected.message, /删除或截断了已导入历史/u);
  const direct = await request(`/sessions/${sessionId}/messages`, 'POST', { content: '不能绕过核对继续' });
  assert.equal(direct.code, 40901);
  assert.equal(source.state.runCalls, 1);
});

test('待核对轮次在补核期间发现版本变化时整次回滚，不会清除状态或提前推进版本', { timeout: 30000 }, async t => {
  const { home, cwd, source, request } = await fixture(t, baseMessages, {
    mutate(state) {
      state.recordRunMessages = true;
      state.interruptRun = 'disconnect';
      state.captureFailures = 1;
    },
  });
  const workspace = await request('/workspaces', 'POST', {
    name: '待核对事务项目', kind: 'coding', rootPath: cwd,
  });
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const imported = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  const sessionId = imported.data.session.id;
  assert.equal((await request(`/sessions/${sessionId}/messages`, 'POST', { content: '形成待核对事务' })).code, 0);
  for (let attempt = 0; attempt < 100; attempt++) {
    const history = await request(`/sessions/${sessionId}/history`);
    if (history.data.events.some(event => event.type === 'turn_error')) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }

  source.state.captureRevision = 'revision-capture-raced';
  const rejected = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(rejected.code, 40901);
  assert.match(rejected.message, /补核期间发生变化/u);
  const store = new Store(home);
  try {
    const saved = store.get('SELECT source_revision AS revision FROM external_session_imports WHERE session_id=?', sessionId);
    assert.equal(saved.revision, 'revision-1');
    assert.equal(store.pendingExternalSessionTurns(sessionId).length, 1);
  } finally {
    store.close();
  }

  source.state.captureRevision = '';
  const synchronized = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(synchronized.code, 0, synchronized.message);
  const after = new Store(home);
  try {
    const saved = after.get('SELECT source_revision AS revision FROM external_session_imports WHERE session_id=?', sessionId);
    assert.equal(saved.revision, source.state.revision);
    assert.equal(after.pendingExternalSessionTurns(sessionId).length, 0);
  } finally {
    after.close();
  }
});

test('多段助手消息按同轮正文关联到原事件，不因分段和空白差异重复导入', { timeout: 30000 }, async t => {
  const { cwd, source, request } = await fixture(t, baseMessages, {
    mutate(state) {
      state.recordRunMessages = true;
      state.streamText = '第一段第二段';
      state.replyText = '第一段第二段';
      state.assistantSegments = ['第一段', '第二段'];
    },
  });
  const workspace = await request('/workspaces', 'POST', {
    name: '多段回复项目', kind: 'coding', rootPath: cwd,
  });
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const imported = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  const sessionId = imported.data.session.id;
  assert.equal((await request(`/sessions/${sessionId}/messages`, 'POST', { content: '分段回答' })).code, 0);
  for (let attempt = 0; attempt < 100 && source.state.captureCalls === 0; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await waitTurnSettled(request, sessionId);
  const synchronized = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(synchronized.code, 0, synchronized.message);
  assert.equal(synchronized.data.importedMessages, 0);
  const history = await request(`/sessions/${sessionId}/history`);
  const localTurn = history.data.events.find(event => event.type === 'user_message' &&
    event.payload.content === '分段回答')?.payload.turnId;
  const replies = history.data.events.filter(event =>
    event.type === 'assistant_message' && !event.payload.thinking);
  assert.equal(replies.length, 2);
  assert.equal(replies.at(-1).payload.content, '第一段\n\n第二段');
  assert.equal(replies.at(-1).payload.turnId, localTurn);
  assert.equal(history.data.events.some(event => event.payload.imported === true &&
    (event.payload.content === '第一段' || event.payload.content === '第二段')), false);
});

test('同 ID 的未完成回答只在明确前缀补全时更新原事件，正文改写仍拒绝', { timeout: 30000 }, async t => {
  const { cwd, source, request } = await fixture(t, baseMessages, {
    mutate(state) {
      state.recordRunMessages = true;
      state.interruptRun = 'disconnect';
      state.streamText = '前半后半';
      state.replyText = '前半';
    },
  });
  const workspace = await request('/workspaces', 'POST', {
    name: '前缀补全项目', kind: 'coding', rootPath: cwd,
  });
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const imported = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  const sessionId = imported.data.session.id;
  assert.equal((await request(`/sessions/${sessionId}/messages`, 'POST', { content: '断开后补全' })).code, 0);
  for (let attempt = 0; attempt < 100 && source.state.captureCalls === 0; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await waitTurnSettled(request, sessionId);
  const assistant = source.state.messages.find(message =>
    message.turnId?.startsWith('turn-local-') && message.role === 'assistant');
  assistant.content = '前半后半';
  source.state.revision = 'revision-prefix-completed';
  const synchronized = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(synchronized.code, 0, synchronized.message);
  const history = await request(`/sessions/${sessionId}/history`);
  assert.equal(history.data.events.filter(event =>
    event.type === 'assistant_message' && event.payload.content === '前半后半').length, 1);
  assert.equal(history.data.events.filter(event =>
    event.type === 'turn_error').length, 1);

  assistant.content = '无关改写';
  source.state.revision = 'revision-prefix-rewritten';
  const rejected = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(rejected.code, 40901);
  assert.match(rejected.message, /改写已导入历史/u);
});

test('回读暂时只有用户消息时保留原轮次，补齐回复后不拆成两张卡', { timeout: 30000 }, async t => {
  const { cwd, source, request } = await fixture(t, baseMessages, {
    mutate(state) {
      state.recordRunMessages = true;
      state.interruptRun = 'disconnect';
      state.captureUserOnly = 1;
      state.streamText = '完整回答';
      state.replyText = '完整回答';
    },
  });
  const workspace = await request('/workspaces', 'POST', {
    name: '不完整回读项目', kind: 'coding', rootPath: cwd,
  });
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const imported = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  const sessionId = imported.data.session.id;
  assert.equal((await request(`/sessions/${sessionId}/messages`, 'POST', { content: '不完整回读' })).code, 0);
  for (let attempt = 0; attempt < 100 && source.state.captureCalls < 1; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await waitTurnSettled(request, sessionId);
  const synchronized = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(synchronized.code, 0, synchronized.message);
  const { projectEventsToChatEntries } = await import('../renderer/src/utils/harness.ts');
  const history = await request(`/sessions/${sessionId}/history`);
  const entries = projectEventsToChatEntries(history.data.events, []);
  const localTurn = history.data.events.find(event => event.type === 'user_message' &&
    event.payload.content === '不完整回读')?.payload.turnId;
  const cards = entries.filter(entry => entry.role === 'assistant' && entry.turnId === localTurn);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].content, '完整回答');
  assert.ok(cards[0].errorMessage);
});

test('首轮本地未收到正文时先补齐回答，再发送后续问题不会把回答排到下一轮之后', { timeout: 30000 }, async t => {
  const { cwd, source, request } = await fixture(t, baseMessages, {
    mutate(state) {
      state.recordRunMessages = true;
      state.interruptRun = 'disconnect';
      state.streamText = '';
      state.replyText = '第一轮补回回答';
    },
  });
  const workspace = await request('/workspaces', 'POST', {
    name: '缺正文排序项目', kind: 'coding', rootPath: cwd,
  });
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const imported = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  const sessionId = imported.data.session.id;
  assert.equal((await request(`/sessions/${sessionId}/messages`, 'POST', { content: '第一问' })).code, 0);
  for (let attempt = 0; attempt < 100; attempt++) {
    const history = await request(`/sessions/${sessionId}/history`);
    if (history.data.events.some(event => event.type === 'turn_error')) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal((await request(`/sessions/${sessionId}/messages`, 'POST', { content: '第二问' })).code, 0);
  for (let attempt = 0; attempt < 100 && source.state.runCalls < 2; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  const history = await request(`/sessions/${sessionId}/history`);
  const q1 = history.data.events.find(event => event.type === 'user_message' && event.payload.content === '第一问');
  const a1 = history.data.events.find(event => event.type === 'assistant_message' &&
    event.payload.content === '第一轮补回回答');
  const q2 = history.data.events.find(event => event.type === 'user_message' && event.payload.content === '第二问');
  assert.ok(q1 && a1 && q2);
  assert.ok(a1.seq > q1.seq && a1.seq < q2.seq, `${q1.seq},${a1.seq},${q2.seq}`);
});

test('并发首次导入在读取来源前互斥，后到请求不会把历史会话改成已绑定', { timeout: 30000 }, async t => {
  const { cwd, request, source } = await fixture(t, baseMessages);
  const workspace = await request('/workspaces', 'POST', {
    name: '并发导入项目', kind: 'coding', rootPath: cwd,
  });
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const hold = Promise.withResolvers();
  source.state.readWait = hold.promise;
  const history = request('/external-sessions/import', 'POST', {
    ...ref, mode: 'history', workspaceId: workspace.data.id,
  });
  for (let attempt = 0; attempt < 100 && source.state.readCalls === 0; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const competing = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(competing.code, 40901);
  assert.match(competing.message, /另一次导入/u);
  hold.resolve();
  const first = await history;
  assert.equal(first.code, 0, first.message);
  assert.equal(first.data.resumeBound, false);
  const sessions = await request('/sessions');
  assert.equal(sessions.data.filter(session => session.id === first.data.session.id).length, 1);
});

test('超过 400 页的来源可按导入额度分批完成，重启后从保存的游标继续', { timeout: 60000 }, async t => {
  const messages = Array.from({ length: 2_005 }, (_, index) => ({
    id: `long-${index}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `长历史 ${index}`,
    createdAt: new Date(Date.UTC(2026, 11, 16, 8, 0, index)).toISOString(),
  }));
  const { cwd, source, request, restart } = await fixture(t, messages, {
    mutate(state) {
      state.pageSize = 5;
      state.revisionCoversHistory = true;
    },
  });
  const workspace = await request('/workspaces', 'POST', {
    name: '超长历史项目', kind: 'coding', rootPath: cwd,
  });
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const first = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(first.code, 0, first.message);
  assert.equal(first.data.importedMessages, 2_000);
  assert.equal(first.data.truncated, true);
  assert.equal(source.state.readCalls, 400);
  const readsAfterScan = source.state.readCalls;
  await restart();
  const second = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(second.code, 0, second.message);
  assert.equal(second.data.importedMessages, 5);
  assert.equal(second.data.truncated, false);
  assert.equal(second.data.resumeBound, true);
  assert.equal(source.state.readCalls - readsAfterScan, 2);
});

test('分页游标自循环或 A-B-A 重复时明确失败并释放来源锁，修正后可重新导入', { timeout: 30000 }, async t => {
  for (const cursorMode of ['self', 'cycle']) {
    const { cwd, source, request } = await fixture(t, baseMessages, {
      mutate(state) {
        state.pageSize = 1;
        state.cursorMode = cursorMode;
      },
    });
    const workspace = await request('/workspaces', 'POST', {
      name: `异常游标-${cursorMode}`, kind: 'coding', rootPath: cwd,
    });
    const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
    const failed = await request('/external-sessions/import', 'POST', {
      ...ref, mode: 'history', workspaceId: workspace.data.id,
    });
    assert.equal(failed.code, 40901, cursorMode);
    assert.match(failed.message, /分页游标发生循环/u);
    assert.ok(source.state.readCalls <= 4, `${cursorMode} 不应继续读取无限循环页`);

    source.state.cursorMode = '';
    const retried = await request('/external-sessions/import', 'POST', {
      ...ref, mode: 'history', workspaceId: workspace.data.id,
    });
    assert.equal(retried.code, 0, retried.message);
    assert.equal(retried.data.totalImported, baseMessages.length);
  }
});

test('异常长来源达到单批导入额度即停止，释放导入锁后可从已核对前缀继续', { timeout: 60000 }, async t => {
  const messages = Array.from({ length: 10_001 }, (_, index) => ({
    id: `endless-${index}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `分页 ${index}`,
  }));
  const { cwd, source, request } = await fixture(t, messages, {
    mutate(state) { state.pageSize = 1; },
  });
  const workspace = await request('/workspaces', 'POST', {
    name: '分页资源上限', kind: 'coding', rootPath: cwd,
  });
  const first = await request('/external-sessions/import', 'POST', {
    harnessId: 'codex',
    profileKey,
    externalId: 'source-thread-1',
    mode: 'history',
    workspaceId: workspace.data.id,
  });
  assert.equal(first.code, 0, first.message);
  assert.equal(first.data.importedMessages, 2_000);
  assert.equal(first.data.truncated, true);
  assert.equal(source.state.readCalls, 2_000);

  // 导入锁在达到额度后已经释放，后续合法批次可以继续。
  source.state.pageSize = 100;
  const retried = await request('/external-sessions/import', 'POST', {
    harnessId: 'codex',
    profileKey,
    externalId: 'source-thread-1',
    mode: 'history',
    workspaceId: workspace.data.id,
  });
  assert.equal(retried.code, 0, retried.message);
  assert.equal(retried.data.importedMessages, 2_000);
  assert.equal(retried.data.totalImported, 4_000);
  assert.equal(retried.data.truncated, true);
  assert.equal(source.state.readCalls, 2_040);
});

test('来源分页中途失败时首批也不落库，重试不会留下半截导入会话', { timeout: 30000 }, async t => {
  const messages = Array.from({ length: 251 }, (_, index) => ({
    id: `failed-scan-${index}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `分页失败 ${index}`,
  }));
  const { cwd, request } = await fixture(t, messages, {
    mutate(state) { state.failReadAt = 3; },
  });
  const workspace = await request('/workspaces', 'POST', {
    name: '分页失败项目', kind: 'coding', rootPath: cwd,
  });
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const failed = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'history', workspaceId: workspace.data.id,
  });
  assert.equal(failed.code, 50001);
  const sessions = await request('/sessions');
  assert.equal(sessions.data.some(session => session.title === '导入测试会话'), false);
});

test('旧库缺失、半段和完整回答升级后都按原轮次核对，不批量重导或拆卡', { timeout: 30000 }, async t => {
  const { projectEventsToChatEntries } = await import('../renderer/src/utils/harness.ts');
  const cases = [
    { name: '完整', local: '完整回答', source: '完整回答', mapped: true, expectedImported: 0 },
    { name: '缺失', local: undefined, source: '原线程补回回答', mapped: false, expectedImported: 1 },
    { name: '半段', local: '前半', source: '前半后半', mapped: true, expectedImported: 0 },
    { name: '来源暂缺', local: '完整回答', source: '完整', laterSource: '完整回答', mapped: true, expectedImported: 0 },
  ];
  for (const item of cases) {
    const base = mkdtempSync(join(tmpdir(), `creaone-external-legacy-${item.name}-`));
    const cwd = join(base, 'repo');
    const data = join(base, 'data');
    try {
      mkdirSync(cwd);
      const initial = new Store(data);
      const workspace = initial.createWorkspace({ name: '旧库核对', kind: 'coding', rootPath: cwd });
      const session = initial.createSession({ workspaceId: workspace.id });
      const timestamp = '2026-12-17T08:00:00.000Z';
      initial.run(`INSERT INTO external_session_imports
        (session_id,source_harness,source_profile_key,source_external_id,source_cwd,source_revision,
         imported_through,imported_count,resume_bound,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      session.id, 'codex', profileKey, 'source-thread-1', realpathSync.native(cwd), 'revision-old',
      null, 2, 1, timestamp, timestamp);
      initial.append(session.id, 'user', 'user_message', { content: '旧版本地提问', turnId: 'legacy-turn' });
      if (item.local !== undefined) {
        initial.append(session.id, 'assistant', 'assistant_message', {
          content: item.local, turnId: 'legacy-turn',
        });
      }
      initial.append(session.id, 'system', 'turn_error', {
        sessionId: session.id, turnId: 'legacy-turn', code: 40901, message: '断线时未收到完整回复',
      });
      initial.close();

      const old = new DatabaseSync(join(data, 'creaone.sqlite'));
      old.exec('ALTER TABLE external_session_messages RENAME TO external_session_messages_current');
      old.exec(`CREATE TABLE external_session_messages (
        session_id TEXT NOT NULL, source_item_id TEXT NOT NULL, role TEXT NOT NULL, created_at TEXT,
        origin TEXT NOT NULL DEFAULT 'imported',
        PRIMARY KEY(session_id, source_item_id)
      )`);
      old.prepare(`INSERT INTO external_session_messages
        (session_id,source_item_id,role,created_at,origin) VALUES (?,?,?,?,?)`)
        .run(session.id, 'legacy-q', 'user', timestamp, 'local');
      if (item.mapped) {
        old.prepare(`INSERT INTO external_session_messages
          (session_id,source_item_id,role,created_at,origin) VALUES (?,?,?,?,?)`)
          .run(session.id, 'legacy-a', 'assistant', timestamp, 'local');
      }
      old.exec('DROP TABLE external_session_messages_current');
      old.close();

      const store = new Store(data);
      try {
        const summary = {
          harnessId: 'codex', profileKey, externalId: 'source-thread-1', title: '旧库核对',
          cwd: realpathSync.native(cwd), cwdAvailable: true, updatedAt: '2026-12-17T09:00:00.000Z',
          active: false,
        };
        let sourceContent = item.source;
        const source = {
          async read() {
            return {
              summary,
              profileLabel: 'Codex（旧库测试）',
              sourceRevision: 'revision-new',
              messages: [
                { id: 'legacy-q', role: 'user', content: '旧版本地提问', createdAt: timestamp },
                { id: 'legacy-a', role: 'assistant', content: sourceContent, createdAt: timestamp },
              ],
            };
          },
        };
        const adapter = { externalSessions: { harnessId: 'codex', ...source } };
        const sessions = new ExternalSessions({
          store,
          registry: { get: () => adapter },
          signal: new AbortController().signal,
        });
        if (item.laterSource) {
          const pending = await sessions.import({
            harnessId: 'codex', profileKey, externalId: 'source-thread-1',
            mode: 'resume', workspaceId: workspace.id,
          }).then(() => undefined, error => error);
          assert.equal(pending?.code, 40901, item.name);
          const before = store.db.prepare(`SELECT payload_json AS payloadJson FROM events
            WHERE session_id=? AND type='assistant_message'`).all(session.id)
            .map(row => JSON.parse(row.payloadJson).content);
          assert.deepEqual(before, [item.local], item.name);
          sourceContent = item.laterSource;
        }
        const imported = await sessions.import({
          harnessId: 'codex', profileKey, externalId: 'source-thread-1',
          mode: 'resume', workspaceId: workspace.id,
        });
        assert.equal(imported.importedMessages, item.expectedImported, item.name);
        const rows = store.db.prepare(`SELECT type,payload_json AS payloadJson FROM events
          WHERE session_id=? ORDER BY seq`).all(session.id);
        const events = rows.map(row => ({ ...row, payload: JSON.parse(row.payloadJson) }));
        const replies = events.filter(event =>
          event.type === 'assistant_message' && event.payload.turnId === 'legacy-turn');
        assert.equal(replies.length, 1, item.name);
        assert.equal(replies[0].payload.content, item.laterSource ?? item.source, item.name);
        assert.equal(replies[0].payload.imported, undefined, item.name);
        const entries = projectEventsToChatEntries(events, []);
        const cards = entries.filter(entry => entry.role === 'assistant' && entry.turnId === 'legacy-turn');
        assert.equal(cards.length, 1, item.name);
        assert.equal(cards[0].content, item.laterSource ?? item.source, item.name);
        assert.ok(cards[0].errorMessage, item.name);
        const repeated = await sessions.import({
          harnessId: 'codex', profileKey, externalId: 'source-thread-1',
          mode: 'resume', workspaceId: workspace.id,
        });
        assert.equal(repeated.importedMessages, 0, item.name);
      } finally {
        store.close();
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }
});

test('旧库多轮同步按提问轮次补齐回答，不把同文回答写到另一轮，重启后仍稳定', { timeout: 30000 }, async () => {
  for (const item of [
    { name: '前缀回答', firstReply: '好的，已完成A', secondReply: '好的' },
    { name: '完全同文回答', firstReply: '好的', secondReply: '好的' },
  ]) {
    const base = mkdtempSync(join(tmpdir(), `creaone-external-legacy-turns-${item.name}-`));
    const cwd = join(base, 'repo');
    const data = join(base, 'data');
    try {
      mkdirSync(cwd);
      const timestamp = '2026-12-17T08:00:00.000Z';
      const initial = new Store(data);
      const workspace = initial.createWorkspace({
        name: '旧库多轮核对', kind: 'coding', rootPath: cwd,
      });
      const session = initial.createSession({ workspaceId: workspace.id });
      initial.run(`INSERT INTO external_session_imports
        (session_id,source_harness,source_profile_key,source_external_id,source_cwd,source_revision,
         imported_through,imported_count,resume_bound,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      session.id, 'codex', profileKey, 'source-thread-1', realpathSync.native(cwd), 'revision-old',
      null, 4, 1, timestamp, timestamp);
      const q1EventId = initial.append(session.id, 'user', 'user_message', {
        content: '第一问', turnId: 'turn-one',
      });
      const q2EventId = initial.append(session.id, 'user', 'user_message', {
        content: '第二问', turnId: 'turn-two',
      });
      const a2EventId = initial.append(session.id, 'assistant', 'assistant_message', {
        content: item.secondReply, turnId: 'turn-two',
      });
      initial.close();

      const old = new DatabaseSync(join(data, 'creaone.sqlite'));
      old.exec('ALTER TABLE external_session_messages RENAME TO external_session_messages_current');
      old.exec(`CREATE TABLE external_session_messages (
        session_id TEXT NOT NULL, source_item_id TEXT NOT NULL, role TEXT NOT NULL, created_at TEXT,
        origin TEXT NOT NULL DEFAULT 'imported',
        PRIMARY KEY(session_id, source_item_id)
      )`);
      const insertOld = old.prepare(`INSERT INTO external_session_messages
        (session_id,source_item_id,role,created_at,origin) VALUES (?,?,?,?,?)`);
      for (const [id, role] of [
        ['q1', 'user'], ['a1', 'assistant'], ['q2', 'user'], ['a2', 'assistant'],
      ]) insertOld.run(session.id, id, role, timestamp, 'local');
      old.exec('DROP TABLE external_session_messages_current');
      old.close();

      const store = new Store(data);
      try {
        const summary = {
          harnessId: 'codex',
          profileKey,
          externalId: 'source-thread-1',
          title: '旧库多轮核对',
          cwd: realpathSync.native(cwd),
          cwdAvailable: true,
          updatedAt: '2026-12-17T09:00:00.000Z',
          active: false,
        };
        const source = {
          harnessId: 'codex',
          async read() {
            return {
              summary,
              profileLabel: 'Codex（旧库多轮测试）',
              sourceRevision: 'revision-new',
              messages: [
                { id: 'q1', role: 'user', content: '第一问', createdAt: timestamp },
                { id: 'a1', role: 'assistant', content: item.firstReply, createdAt: timestamp },
                { id: 'q2', role: 'user', content: '第二问', createdAt: timestamp },
                { id: 'a2', role: 'assistant', content: item.secondReply, createdAt: timestamp },
              ],
            };
          },
        };
        const sessions = new ExternalSessions({
          store,
          registry: { get: () => ({ externalSessions: source }) },
          signal: new AbortController().signal,
        });
        const imported = await sessions.import({
          harnessId: 'codex',
          profileKey,
          externalId: 'source-thread-1',
          mode: 'resume',
          workspaceId: workspace.id,
        });
        assert.equal(imported.importedMessages, 1, item.name);

        const readEvents = () => store.db.prepare(`SELECT id,role,seq,payload_json AS payloadJson
          FROM events WHERE session_id=? ORDER BY seq`).all(session.id).map(row => ({
          ...row,
          payload: JSON.parse(row.payloadJson),
        }));
        const events = readEvents();
        assert.deepEqual(
          events.map(event => `${event.role}:${event.payload.turnId}:${event.payload.content}`),
          [
            `user:turn-one:第一问`,
            `assistant:turn-one:${item.firstReply}`,
            `user:turn-two:第二问`,
            `assistant:turn-two:${item.secondReply}`,
          ],
          item.name,
        );
        assert.equal(events[0].id, q1EventId, item.name);
        assert.equal(events[2].id, q2EventId, item.name);
        assert.equal(events[3].id, a2EventId, item.name);

        const repeated = await sessions.import({
          harnessId: 'codex',
          profileKey,
          externalId: 'source-thread-1',
          mode: 'resume',
          workspaceId: workspace.id,
        });
        assert.equal(repeated.importedMessages, 0, item.name);
        assert.deepEqual(readEvents(), events, item.name);

        // 再次从磁盘打开数据库，确认轮次和来源映射已经持久化。
        store.close();
        const reopened = new Store(data);
        try {
          const persisted = reopened.db.prepare(`SELECT payload_json AS payloadJson
            FROM events WHERE session_id=? ORDER BY seq`).all(session.id)
            .map(row => JSON.parse(row.payloadJson));
          assert.deepEqual(persisted.map(payload => payload.content), [
            '第一问', item.firstReply, '第二问', item.secondReply,
          ], item.name);
        } finally {
          reopened.close();
        }
      } finally {
        try { store.close(); } catch { /* 已在重启校验中关闭 */ }
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }
});

test('旧库已标记同步但缺少正文时会先核实并回填，直接发送、排队和重启后都可续聊', { timeout: 30000 }, async t => {
  const { home, cwd, source, request, stop, start } = await fixture(t, baseMessages);
  const originalMessages = baseMessages.map(message => ({ ...message }));
  const workspace = await request('/workspaces', 'POST', {
    name: '旧库正文回填', kind: 'coding', rootPath: cwd,
  });
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const imported = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(imported.code, 0, imported.message);
  const sessionId = imported.data.session.id;

  await stop();
  downgradeExternalSessionMessages(home);
  await start();

  const blocked = await request(`/sessions/${sessionId}/messages`, 'POST', { content: '尚未修复不能发送' });
  assert.equal(blocked.code, 40901);
  assert.equal(source.state.runCalls, 0);

  source.state.messages[0] = { ...source.state.messages[0], content: '来源改写后的提问' };
  source.state.revision = 'revision-legacy-rewritten';
  const rewritten = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(rewritten.code, 40901);
  assert.match(rewritten.message, /改写了?已导入历史/u);

  source.state.messages = originalMessages.map(message => ({ ...message }));
  source.state.revision = 'revision-legacy-recovered';
  const synchronized = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(synchronized.code, 0, synchronized.message);
  assert.equal(synchronized.data.resumeBound, true);

  const readDatabase = () => {
    const database = new DatabaseSync(join(home, 'creaone.sqlite'));
    try {
      return database.prepare(`SELECT source_item_id AS id,content,body_synced AS bodySynced
        FROM external_session_messages WHERE session_id=? ORDER BY rowid`).all(sessionId);
    } finally {
      database.close();
    }
  };
  assert.deepEqual(readDatabase().map(row => ({
    id: row.id, content: row.content, bodySynced: row.bodySynced,
  })), [
    { id: 'm1', content: originalMessages[0].content, bodySynced: 1 },
    { id: 'm2', content: originalMessages[1].content, bodySynced: 1 },
  ]);

  const direct = await request(`/sessions/${sessionId}/messages`, 'POST', { content: '回填后直接续聊' });
  assert.equal(direct.code, 0, direct.message);
  for (let attempt = 0; attempt < 100 && source.state.runCalls < 1; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(source.state.runCalls, 1);
  for (let attempt = 0; attempt < 100; attempt++) {
    const history = await request(`/sessions/${sessionId}/history`);
    if (history.data.events.some(event => event.type === 'turn_completed')) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }

  await stop();
  await start();
  const queued = await request(`/sessions/${sessionId}/queue`, 'POST', { content: '重启后排队续聊' });
  assert.equal(queued.code, 0, queued.message);
  const resumed = await request(`/sessions/${sessionId}/queue`, 'PATCH', {
    revision: queued.data.revision, op: 'resume',
  });
  assert.equal(resumed.code, 0, resumed.message);
  for (let attempt = 0; attempt < 100 && source.state.runCalls < 2; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(source.state.runCalls, 2);
  assert.equal(readDatabase().every(row => row.bodySynced === 1 && row.content), true);
});

test('旧库本地提问与原生系统前缀唯一对应时恢复原回答，不重复导入整轮问答', { timeout: 30000 }, async t => {
  const prefix = 'Codex 系统提示\n\n只在当前线程生效的规则';
  const sourceMessages = [
    { id: 'legacy-prefix-q', role: 'user', content: `${prefix}\n\n旧版本地提问`, createdAt: '2026-12-17T08:00:00.000Z' },
    { id: 'legacy-prefix-a', role: 'assistant', content: '旧版本地回答', createdAt: '2026-12-17T08:01:00.000Z' },
  ];
  const { cwd, source, request } = await fixture(t, sourceMessages, {
    beforeStart({ home, cwd: sourceCwd }) {
      const store = new Store(home);
      const workspace = store.createWorkspace({
        name: '旧库前缀核对', kind: 'coding', rootPath: realpathSync.native(sourceCwd),
      });
      const session = store.createSession({ workspaceId: workspace.id });
      const timestamp = '2026-12-17T08:00:00.000Z';
      store.run(`INSERT INTO external_session_imports
        (session_id,source_harness,source_profile_key,source_external_id,source_cwd,source_revision,
         imported_through,imported_count,resume_bound,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      session.id, 'codex', profileKey, 'source-thread-1', realpathSync.native(sourceCwd), 'revision-1',
      null, 2, 1, timestamp, timestamp);
      store.append(session.id, 'user', 'user_message', {
        content: '旧版本地提问', turnId: 'legacy-prefix-turn',
      });
      store.append(session.id, 'assistant', 'assistant_message', {
        content: '旧版本地回答', turnId: 'legacy-prefix-turn',
      });
      const insert = store.db.prepare(`INSERT INTO external_session_messages
        (session_id,source_item_id,role,created_at,origin) VALUES (?,?,?,?,?)`);
      insert.run(session.id, 'legacy-prefix-q', 'user', timestamp, 'local');
      insert.run(session.id, 'legacy-prefix-a', 'assistant', timestamp, 'local');
      store.close();
      downgradeExternalSessionMessages(home);
    },
  });
  const workspace = await request('/workspaces', 'POST', {
    name: '前缀旧库工作区', kind: 'coding', rootPath: cwd,
  });
  const imported = await request('/external-sessions/import', 'POST', {
    harnessId: 'codex', profileKey, externalId: 'source-thread-1',
    mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(imported.code, 0, imported.message);
  assert.equal(imported.data.importedMessages, 0);

  const history = await request(`/sessions/${imported.data.session.id}/history`);
  const visible = history.data.events.filter(event =>
    event.type === 'user_message' || event.type === 'assistant_message');
  assert.deepEqual(visible.map(event => [event.role, event.payload.content, event.payload.turnId]), [
    ['user', '旧版本地提问', 'legacy-prefix-turn'],
    ['assistant', '旧版本地回答', 'legacy-prefix-turn'],
  ]);
});

test('来源仅对调已确认的整轮顺序时，同步和发送都会拒绝且不启动模型', { timeout: 30000 }, async t => {
  const messages = [
    { id: 'order-q1', role: 'user', content: '第一问' },
    { id: 'order-a1', role: 'assistant', content: '第一答' },
    { id: 'order-q2', role: 'user', content: '第二问' },
    { id: 'order-a2', role: 'assistant', content: '第二答' },
  ];
  const { cwd, source, request } = await fixture(t, messages);
  const workspace = await request('/workspaces', 'POST', {
    name: '历史顺序核对', kind: 'coding', rootPath: cwd,
  });
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  const imported = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(imported.code, 0, imported.message);
  const sessionId = imported.data.session.id;

  source.state.messages = [
    source.state.messages[2], source.state.messages[3],
    source.state.messages[0], source.state.messages[1],
  ];
  // 版本、更新时间和正文都不变，确保验证命中相对顺序规则而不是普通版本变化。
  const synchronized = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(synchronized.code, 40901);
  assert.match(synchronized.message, /重排了?已导入历史/u);

  const sent = await request(`/sessions/${sessionId}/messages`, 'POST', { content: '不能继续发送' });
  assert.equal(sent.code, 40901);
  assert.match(sent.message, /重排了?已导入历史/u);
  assert.equal(source.state.runCalls, 0);
});

test('受可靠版本保护的长会话分批同步复用已核对前缀，五批读取 104 页且零新增只读 1 页', { timeout: 180000 }, async t => {
  const content = '长历史正文 '.repeat(120);
  const messages = Array.from({ length: 10_000 }, (_, index) => ({
    id: `perf-${index}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `${content}${index}`,
    createdAt: new Date(Date.UTC(2026, 11, 16, 8, 0, index)).toISOString(),
  }));
  const { cwd, source, request } = await fixture(t, messages, {
    requestTimeoutMs: 90_000,
    mutate(state) {
      state.pageSize = 100;
      state.revisionCoversHistory = true;
    },
  });
  const workspace = await request('/workspaces', 'POST', {
    name: '长会话读取优化', kind: 'coding', rootPath: cwd,
  });
  const ref = { harnessId: 'codex', profileKey, externalId: 'source-thread-1' };
  for (let batch = 0; batch < 5; batch++) {
    const imported = await request('/external-sessions/import', 'POST', {
      ...ref, mode: 'resume', workspaceId: workspace.data.id,
    });
    assert.equal(imported.code, 0, `${batch + 1}: ${imported.message}`);
    assert.equal(imported.data.importedMessages, 2_000);
  }
  assert.equal(source.state.readCalls, 104);
  const repeated = await request('/external-sessions/import', 'POST', {
    ...ref, mode: 'resume', workspaceId: workspace.data.id,
  });
  assert.equal(repeated.code, 0, repeated.message);
  assert.equal(repeated.data.importedMessages, 0);
  assert.equal(repeated.data.resumeBound, true);
  assert.equal(source.state.readCalls, 105);
});

async function recoveryFixture(t) {
  const f = await fixture(t, [
    { id: 'm1', role: 'user', content: '先检查项目', createdAt: '2026-12-16T08:01:00.000Z' },
    { id: 'm2', role: 'assistant', content: '已经检查完成', createdAt: '2026-12-16T08:02:00.000Z' },
  ]);
  const sync = () => f.request('/external-sessions/import', 'POST', {
    harnessId: 'codex', profileKey, externalId: 'source-thread-1',
    mode: 'resume', createWorkspace: true,
  });
  const first = await sync();
  assert.equal(first.code, 0, first.message);
  const path = '/sessions/' + first.data.session.id;
  const history = async () => (await f.request(path + '/history')).data.events;
  const send = async (content, answer) => {
    f.source.state.streamText = f.source.state.replyText = answer;
    const response = await f.request(path + '/messages', 'POST', { content });
    assert.equal(response.code, 0, response.message);
    for (let attempt = 0; attempt < 200; attempt++) {
      if ((await history()).some(event => event.type === 'turn_completed' &&
          event.payload.turnId === response.data.turnId)) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('未完成本轮发送');
  };
  f.source.state.recordRunMessages = true;
  return { ...f, sync, send, history };
}

test('旧库重复提问有歧义时同时隔离该轮回答，同步和重启后不串轮', { timeout: 30000 }, async t => {
  const f = await recoveryFixture(t);
  await f.send('第一问', '第一答');
  await f.send('继续', '第二答');
  await f.send('继续', '第三答');
  const answers = async () => (await f.history())
    .filter(event => event.type === 'assistant_message')
    .map(event => [event.payload.content, event.payload.turnId]);
  const before = await answers();

  await f.stop();
  downgradeExternalSessionMessages(f.home);
  await f.start();
  const synchronized = await f.sync();
  assert.equal(synchronized.code, 0, synchronized.message);
  assert.equal(synchronized.data.resumeBound, false);
  assert.match(synchronized.data.warnings.join('\n'), /无法可靠判断对应关系/u);
  assert.doesNotMatch(synchronized.data.warnings.join('\n'), /达到导入上限/u);
  assert.deepEqual(await answers(), before);

  assert.equal((await f.sync()).code, 0);
  assert.deepEqual(await answers(), before);
  await f.restart();
  assert.deepEqual(await answers(), before);
});

test('旧库带系统前缀的重复提问同样不会跨轮复制回答', { timeout: 30000 }, async t => {
  const f = await recoveryFixture(t);
  f.source.state.promptPrefix = 'Codex 系统提示\n\n只在当前线程生效的规则';
  await f.send('第一问', '第一答');
  await f.send('继续', '第二答');
  await f.send('继续', '第三答');
  const answers = async () => (await f.history())
    .filter(event => event.type === 'assistant_message')
    .map(event => [event.payload.content, event.payload.turnId]);
  const before = await answers();

  await f.stop();
  downgradeExternalSessionMessages(f.home);
  await f.start();
  const synchronized = await f.sync();
  assert.equal(synchronized.code, 0, synchronized.message);
  assert.match(synchronized.data.warnings.join('\n'), /无法可靠判断对应关系/u);
  assert.deepEqual(await answers(), before);
});

test('同步补入中间整轮历史后按来源位置展示，并能连续续聊和重启', { timeout: 30000 }, async t => {
  const f = await recoveryFixture(t);
  await f.send('第三问', '第三答');
  f.source.state.messages.splice(2, 0,
    { id: 'q2', role: 'user', content: '第二问' },
    { id: 'a2', role: 'assistant', content: '第二答' });
  f.source.state.revision = 'recovered-middle-turn';
  const synchronized = await f.sync();
  assert.equal(synchronized.code, 0, synchronized.message);
  assert.equal(synchronized.data.resumeBound, true);

  const visible = async () => (await f.history())
    .filter(event => event.type === 'user_message' || event.type === 'assistant_message')
    .map(event => event.payload.content);
  assert.deepEqual(await visible(), [
    '先检查项目', '已经检查完成', '第二问', '第二答', '第三问', '第三答',
  ]);

  await f.send('第四问', '第四答');
  await f.restart();
  await f.send('第五问', '第五答');
  assert.equal((await f.sync()).code, 0);
});

test('同步补入中间缺失回答时保留本轮归属，后续发送顺序校验仍通过', { timeout: 30000 }, async t => {
  const f = await recoveryFixture(t);
  await f.send('第三问', '第三答');
  f.source.state.messages.splice(2, 0,
    { id: 'middle-answer', role: 'assistant', content: '补回的中间回答' });
  f.source.state.revision = 'recovered-middle-answer';
  const synchronized = await f.sync();
  assert.equal(synchronized.code, 0, synchronized.message);
  assert.equal(synchronized.data.importedMessages, 1);

  const visible = await f.history();
  const contents = visible
    .filter(event => event.type === 'user_message' || event.type === 'assistant_message')
    .map(event => event.payload.content);
  assert.deepEqual(contents, [
    '先检查项目', '已经检查完成', '补回的中间回答', '第三问', '第三答',
  ]);
  await f.send('第四问', '第四答');
  await f.restart();
  await f.send('第五问', '第五答');
  assert.equal((await f.sync()).code, 0);
});

function reviewTurns(start, count) {
  return Array.from({ length: count }, (_, index) => [
    { id: 'q' + (index + start), role: 'user', content: '问题' + (index + start) },
    { id: 'a' + (index + start), role: 'assistant', content: '答案' + (index + start) },
  ]).flat();
}

test('中间补入的提问恰好位于历史分页边界，返回的小数游标可以读取上一页', { timeout: 30000 }, async t => {
  const f = await recoveryFixture(t);
  const state = f.source.state;
  state.messages.push(...reviewTurns(3, 23));
  state.revision = 'r2';
  assert.equal((await f.sync()).code, 0);
  state.messages.splice(2, 0, ...reviewTurns(2, 1));
  state.revision = 'r3';
  const added = await f.sync();
  assert.equal(added.code, 0, added.message);
  const path = '/sessions/' + added.data.session.id + '/history';
  const latest = (await f.request(path + '?view=compact')).data;
  assert.equal(latest.events[0].payload.content, '问题2');
  assert.equal(latest.before, 2.3333333333333335);
  const older = await f.request(path + '?view=compact&before=' + latest.before);
  assert.equal(older.code, 0, older.message);
  assert.deepEqual(older.data.events.map(event => event.payload.content), ['先检查项目', '已经检查完成']);

  const readAll = async (view) => {
    const pages = [];
    let before;
    do {
      const response = await f.request(path + '?' + view + (before === undefined ? '' : '&before=' + before));
      assert.equal(response.code, 0, response.message);
      pages.push(response.data.events);
      before = response.data.before;
    } while (before !== null);
    return pages.reverse().flat();
  };
  const expected = (await f.request(path.replace('/history', '/events'))).data;
  for (const view of ['view=full', 'view=compact']) {
    const events = await readAll(view);
    assert.deepEqual(events.map(event => event.id), expected.map(event => event.id));
    assert.equal(new Set(events.map(event => event.id)).size, events.length);
  }
  await f.restart();
  const restarted = await readAll('view=compact');
  assert.deepEqual(restarted.map(event => event.id), expected.map(event => event.id));
});

test('补回 30 轮有效历史，应当能同步', { timeout: 30000 }, async t => {
  const f = await recoveryFixture(t);
  await f.send('第32问', '第32答');
  f.source.state.messages.splice(2, 0, ...reviewTurns(2, 30));
  f.source.state.revision = 'r3';
  const added = await f.sync();
  assert.equal(added.code, 0, added.message);
  assert.equal(added.data.importedMessages, 60);
  await f.restart();
  await f.send('第33问', '第33答');
  assert.equal((await f.sync()).code, 0);
});

test('已续聊轮次中新补的首段回答应在原末段之前', { timeout: 30000 }, async t => {
  const f = await recoveryFixture(t);
  await f.send('第二问', '第二答末段');
  await f.send('第三问', '第三答');
  const state = f.source.state;
  state.messages.splice(3, 0, { id: 'start', role: 'assistant', content: '第二答首段' });
  state.revision = 'r4';
  const synchronized = await f.sync();
  assert.equal(synchronized.code, 0, synchronized.message);
  assert.equal(synchronized.data.resumeBound, true);
  const entries = (await f.history()).filter(event =>
    event.type === 'user_message' || event.type === 'assistant_message');
  assert.deepEqual(entries.map(event => event.payload.content), state.messages.map(message => message.content));
  assert.equal(entries.find(event => event.payload.content === '第二答首段').payload.turnId,
    entries.find(event => event.payload.content === '第二问').payload.turnId);
  state.messages.splice(5, 0, { id: 'end', role: 'assistant', content: '第二答尾段' });
  state.revision = 'r4b';
  const tailAdded = await f.sync();
  assert.equal(tailAdded.code, 0, tailAdded.message);
  const tailEntries = (await f.history()).filter(event =>
    event.type === 'user_message' || event.type === 'assistant_message');
  assert.deepEqual(tailEntries.map(event => event.payload.content),
    state.messages.map(message => message.content));
});

test('已合并回答中间补回片段时按来源顺序重建同一助手事件', { timeout: 30000 }, async t => {
  const f = await recoveryFixture(t);
  f.source.state.assistantSegments = ['第二答首段', '第二答末段'];
  await f.send('第二问', '第二答首段第二答末段');
  f.source.state.assistantSegments = [];
  f.source.state.messages.splice(4, 0, {
    id: 'middle', role: 'assistant', content: '第二答中段',
  });
  f.source.state.revision = 'r5';
  const synchronized = await f.sync();
  assert.equal(synchronized.code, 0, synchronized.message);
  assert.equal(synchronized.data.importedMessages, 1);
  const entries = (await f.history()).filter(event =>
    event.type === 'user_message' || event.type === 'assistant_message');
  const answer = entries.find(event => event.payload.turnId ===
    entries.find(inner => inner.payload.content === '第二问')?.payload.turnId &&
    event.type === 'assistant_message');
  assert.equal(answer?.payload.content, '第二答首段\n\n第二答中段\n\n第二答末段');
  await f.restart();
  await f.send('第三问', '第三答');
  assert.equal((await f.sync()).code, 0);
});

test('来源活动状态未知时，暂停绑定不应提示已绑定', { timeout: 30000 }, async t => {
  const f = await recoveryFixture(t);
  f.source.state.active = null;
  await f.send('继续', '第一答');
  await f.send('继续', '第二答');
  await f.stop();
  downgradeExternalSessionMessages(f.home);
  await f.start();
  const synchronized = await f.sync();
  assert.equal(synchronized.code, 0, synchronized.message);
  assert.equal(synchronized.data.resumeBound, false);
  assert.doesNotMatch(synchronized.data.warnings.join('\n'), /已绑定原会话/u);
});

for (const withNotice of [false, true]) {
  test('Claude 续聊时登记内部任务通知但不误拦下一次发送 ' + withNotice, { timeout: 30000 }, async t => {
    const home = mkdtempSync(join(tmpdir(), 'creaone-notify-'));
    const cwd = realpathSync.native(home);
    const sessionId = 'test-notification';
    const info = { sessionId, cwd, summary: 'Claude', lastModified: Date.now(), fileSize: 150 };
    const message = (type, uuid, content) => ({
      type, uuid, session_id: sessionId, message: { content: [{ type: 'text', text: content }] },
    });
    const rows = [message('user', 'u1', '第一问'), message('assistant', 'a1', '第一答')];
    let runs = 0;
    const adapter = new ClaudeCodeAdapter(async function* (_file, options) {
      runs++;
      rows.push(message('user', options.messageUuid, options.prompt));
      if (withNotice && runs === 1) rows.push(message('user', 'notice', claudeTaskNotification));
      const answer = message('assistant', 'a' + (runs + 1), '回答' + runs);
      rows.push(answer);
      info.lastModified += 2000;
      info.fileSize += 256;
      yield answer;
      yield { type: 'result', subtype: 'success', session_id: sessionId, num_turns: 1 };
    }, async () => ({
      async listSessions() { return [info]; },
      async getSessionInfo() { return info; },
      async getSessionMessages(_id, { offset = 0, limit = rows.length } = {}) {
        return rows.slice(offset, offset + limit);
      },
    }));
    adapter.probe = async () => ({
      id: 'claude-code', name: 'Claude Code', available: true, authenticated: true,
      version: 'test', executablePath: process.execPath, configuredPath: process.execPath,
      defaultModel: '', reason: null, models: [], capabilities: adapter.capabilities,
      checkedAt: new Date().toISOString(),
    });
    const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [adapter] });
    t.after(async () => {
      await runtime.close();
      rmSync(home, { recursive: true, force: true });
    });
    const api = async (path, method = 'GET', body) => (await fetch(runtime.config.baseUrl + path, {
      method,
      headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })).json();
    await api('/harnesses/claude-code/config', 'PATCH', { executablePath: process.execPath });
    const signal = new AbortController().signal;
    const ref = (await adapter.externalSessions.list({}, { limit: 1 }, signal)).sessions[0];
    const sync = () => api('/external-sessions/import', 'POST', {
      harnessId: ref.harnessId, profileKey: ref.profileKey, externalId: ref.externalId,
      mode: 'resume', createWorkspace: true,
    });
    const imported = await sync();
    assert.equal(imported.code, 0, imported.message);
    const path = '/sessions/' + imported.data.session.id;
    const send = async (content) => {
      const response = await api(path + '/messages', 'POST', { content });
      if (response.code) return response;
      for (let attempt = 0; attempt < 150; attempt++) {
        const history = (await api(path + '/history')).data.events;
        const end = history.find(event =>
          ['turn_completed', 'turn_error'].includes(event.type) &&
          event.payload.turnId === response.data.turnId);
        if (end) {
          assert.equal(end.type, 'turn_completed', JSON.stringify(end.payload));
          return response;
        }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.fail('没有收到终态');
    };
    assert.equal((await send('第二问')).code, 0);
    const next = await send('第三问');
    assert.equal(next.code, 0, next.message);
    assert.equal(runs, 2);
    if (withNotice) {
      const database = new DatabaseSync(join(home, 'creaone.sqlite'));
      try {
        const row = database.prepare(`SELECT origin,body_synced AS bodySynced,source_position AS sourcePosition
          FROM external_session_messages WHERE source_item_id='notice'`).get();
        assert.deepEqual({ ...row }, { origin: 'internal', bodySynced: 1, sourcePosition: 3 });
      } finally {
        database.close();
      }
    }
  });
}
