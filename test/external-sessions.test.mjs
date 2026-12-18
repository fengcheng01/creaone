import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { startRuntime } from '../src/runtime/server.ts';
import { Store } from '../src/storage/db.ts';

const profileKey = 'a'.repeat(32);

function createSource(cwd, initialMessages) {
  const state = {
    cwd,
    cwdAvailable: true,
    active: false,
    revision: 'revision-1',
    revisions: [],
    updatedAt: '2026-12-17T08:00:00.000Z',
    messages: initialMessages,
    listCalls: 0,
    readCalls: 0,
    captureCalls: 0,
    captureFailures: 0,
    captureEmpty: 0,
    readWait: undefined,
    runCalls: 0,
    delivered: false,
    recordRunMessages: false,
    promptPrefix: '',
    streamText: '已继续',
    replyText: '已继续',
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
      async list() {
        state.listCalls++;
        return { sessions: [summary()] };
      },
      async read(_config, input) {
        state.readCalls++;
        const wait = state.readWait;
        if (wait) {
          state.readWait = undefined;
          await wait;
        }
        const offset = input.cursor ? Number(input.cursor) : 0;
        const page = state.messages.slice(offset, offset + input.limit);
        const next = offset + page.length < state.messages.length ? String(offset + page.length) : undefined;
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
        const localIds = new Set(local.map(message => message.id));
        const hasForeign = state.messages.some(message => !known.has(message.id) && !localIds.has(message.id));
        const capturedMessages = local.map(({ turnId: _turnId, ...message }) => message);
        const userMessageId = capturedMessages.find(message => message.role === 'user')?.id;
        return {
          summary: summary(),
          messages: capturedMessages,
          ...(userMessageId ? { userMessageId } : {}),
          ...(local.length && !hasForeign ? { sourceRevision: state.revision } : {}),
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
        const localMessages = [
          {
            id: `local-${state.runCalls}-user`,
            role: 'user',
            content: [state.promptPrefix, request.input.content].filter(Boolean).join('\n\n'),
            createdAt: timestamp,
            turnId,
          },
          {
            id: `local-${state.runCalls}-assistant`,
            role: 'assistant',
            content: state.replyText,
            createdAt: timestamp,
            turnId,
          },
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
  const source = createSource(cwd, messages);
  if (options.mutate) options.mutate(source.state);
  let runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [source.adapter] });
  t.after(async () => {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });
  const request = async (path, method = 'GET', body) => (await fetch(runtime.config.baseUrl + path, {
    method,
    headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  })).json();
  await request('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath });
  const restart = async () => {
    await runtime.close();
    runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [source.adapter] });
    await request('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath });
  };
  return { home, cwd, source, request, restart };
}

const baseMessages = [
  { id: 'm1', role: 'user', content: '先检查项目', createdAt: '2026-12-16T08:01:00.000Z' },
  { id: 'm2', role: 'assistant', content: '已经检查完成', createdAt: '2026-12-16T08:02:00.000Z' },
];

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
      { id: 'old-local', origin: 'local', bodySynced: 1 },
    ]);
    assert.equal(store.externalSessionImportedMessageIds('old-session').has('old-imported'), true);
    assert.equal(store.externalSessionSyncedMessageIds('old-session').has('old-local'), true);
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
    { name: '首个文本块前', streamText: '', replyText: '完整回答', imported: 1 },
    { name: '半段回复后', streamText: '前半', replyText: '前半后半', imported: 1 },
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

test('首次分页后原线程删除旧消息并新增超过一批，连续同步仍拒绝续接', { timeout: 30000 }, async t => {
  const messages = Array.from({ length: 2_001 }, (_, index) => ({
    id: `cut-${index}`,
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `截断测试 ${index}`,
    createdAt: new Date(Date.UTC(2026, 11, 16, 8, 0, index)).toISOString(),
  }));
  const { cwd, source, request } = await fixture(t, messages);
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
