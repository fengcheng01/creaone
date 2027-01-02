import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { HandoffBuilder } from '../src/runtime/harnesses/handoff.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { Store } from '../src/storage/db.ts';

const markerKey = 'legacy-handoff-selections-paused-v1';
const oldAttachmentId = 'a'.repeat(24);
const oldSelectedContext = '旧版已选摘录不应再注入';

function insertSelection(store, {
  id, sessionId, harnessId = 'codex', kind = 'attachment', status,
  turnId = null, deliveredAt = null, payload,
}) {
  store.run(`INSERT INTO session_handoff_selections
    (id,session_id,harness_id,kind,source_seq,source_round,source_turn_id,label,preview,payload_json,
     status,turn_id,created_at,delivered_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  id, sessionId, harnessId, kind, 1, 1, 'old-turn', '旧版交接项', '旧版选择',
  JSON.stringify(payload), status, turnId, '2026-01-01T00:00:00.000Z', deliveredAt);
}

function cleanupHome(t, home, ...closers) {
  t.after(async () => {
    // Windows 上未关闭的 SQLite 会持有目录句柄，必须先释放连接再删除临时目录。
    for (const close of closers.reverse()) await close();
    rmSync(home, { recursive: true, force: true });
  });
}

test('升级一次性暂停旧待发送交接项，保留终态和历史，二次启动不暂停新项', t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-handoff-migration-'));
  cleanupHome(t, home);
  const initial = new Store(home);
  let sessionId;
  let eventSnapshot;
  let terminalSnapshot;
  try {
    sessionId = initial.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: '旧版交接' }).id;
    initial.append(sessionId, 'user', 'user_message', {
      content: '历史消息保持不变', attachments: [{ id: 'b'.repeat(24), kind: 'file', name: '历史附件.txt', mime: 'text/plain', size: 3 }],
    });
    initial.append(sessionId, 'assistant', 'assistant_message', { content: '历史回答保持不变' });
    insertSelection(initial, {
      id: 'legacy-pending', sessionId, status: 'pending',
      payload: { attachment: { id: oldAttachmentId, kind: 'file', name: '旧附件.txt', mime: 'text/plain', size: 3 } },
    });
    insertSelection(initial, {
      id: 'legacy-sending', sessionId, kind: 'excerpt', status: 'sending', turnId: 'old-sending-turn',
      payload: { excerpt: oldSelectedContext, role: 'user' },
    });
    insertSelection(initial, {
      id: 'already-delivered', sessionId, status: 'delivered', turnId: 'delivered-turn',
      deliveredAt: '2026-01-02T00:00:00.000Z',
      payload: { attachment: { id: 'c'.repeat(24), kind: 'file', name: '已送达.txt', mime: 'text/plain', size: 3 } },
    });
    insertSelection(initial, {
      id: 'already-cancelled', sessionId, kind: 'code', status: 'cancelled',
      payload: { reference: 'src/a.ts', path: 'src/a.ts', excerpt: 'const a = 1;' },
    });
    eventSnapshot = initial.all(`
      SELECT id,session_id AS sessionId,seq,role,type,payload_json AS payloadJson,created_at AS createdAt
      FROM events ORDER BY seq
    `).map(row => ({ ...row }));
    terminalSnapshot = initial.all(`
      SELECT id,status,turn_id AS turnId,delivered_at AS deliveredAt,payload_json AS payloadJson
      FROM session_handoff_selections WHERE id IN ('already-delivered','already-cancelled') ORDER BY id
    `).map(row => ({ ...row }));
    initial.run('DELETE FROM app_settings WHERE key=?', markerKey);
  } finally {
    initial.close();
  }

  const migrated = new Store(home);
  try {
    const rows = Object.fromEntries(migrated.all(`
      SELECT id,status,turn_id AS turnId,delivered_at AS deliveredAt
      FROM session_handoff_selections WHERE id LIKE 'legacy-%' ORDER BY id
    `).map(row => [row.id, { ...row }]));
    assert.deepEqual(rows, {
      'legacy-pending': { id: 'legacy-pending', status: 'paused', turnId: null, deliveredAt: null },
      'legacy-sending': {
        id: 'legacy-sending', status: 'paused', turnId: 'old-sending-turn', deliveredAt: null,
      },
    });
    // 待核对项在交接卡可见，但不进入发送规划的 pending 集合，也不能被 claim。
    assert.deepEqual(
      migrated.pendingHandoffSelections(sessionId, 'codex').map(item => [item.id, item.status]).sort(),
      [['legacy-pending', 'paused'], ['legacy-sending', 'paused']],
    );
    assert.throws(
      () => migrated.claimPendingHandoffSelections(sessionId, 'codex', ['legacy-pending'], 'attempt-turn'),
      error => error.code === 40901 && /已暂停/u.test(error.message),
    );
    // 用户明确放弃待核对项落 cancelled，不留死状态。
    migrated.cancelPendingHandoffSelection(sessionId, 'codex', 'legacy-pending');
    assert.equal(migrated.handoffSelection(sessionId, 'codex', 'legacy-pending')?.status, 'cancelled');
    assert.equal(migrated.get('SELECT count(*) AS count FROM app_settings WHERE key=?', markerKey).count, 1);
    assert.deepEqual(migrated.all(`
      SELECT id,session_id AS sessionId,seq,role,type,payload_json AS payloadJson,created_at AS createdAt
      FROM events ORDER BY seq
    `).map(row => ({ ...row })), eventSnapshot);
    assert.deepEqual(migrated.all(`
      SELECT id,status,turn_id AS turnId,delivered_at AS deliveredAt,payload_json AS payloadJson
      FROM session_handoff_selections WHERE id IN ('already-delivered','already-cancelled') ORDER BY id
    `).map(row => ({ ...row })), terminalSnapshot);

    migrated.replacePendingHandoffSelection({
      id: 'post-upgrade', sessionId, harnessId: 'codex', kind: 'attachment', sourceSeq: 2, round: 1,
      label: '升级后新确认', preview: '升级后确认', payload: {
        attachment: { id: 'd'.repeat(24), kind: 'file', name: '新附件.txt', mime: 'text/plain', size: 3 },
      },
      status: 'pending', createdAt: '2026-01-03T00:00:00.000Z',
    });
  } finally {
    migrated.close();
  }

  const reopened = new Store(home);
  try {
    assert.deepEqual(reopened.pendingHandoffSelections(sessionId, 'codex').map(item => ({
      id: item.id, status: item.status,
    })).sort((a, b) => a.id.localeCompare(b.id)), [
      { id: 'legacy-sending', status: 'paused' },
      { id: 'post-upgrade', status: 'pending' },
    ]);
    assert.equal(reopened.handoffSelection(sessionId, 'codex', 'legacy-sending')?.status, 'paused');
    assert.deepEqual(reopened.all(`
      SELECT id,status,turn_id AS turnId,delivered_at AS deliveredAt,payload_json AS payloadJson
      FROM session_handoff_selections WHERE id IN ('already-delivered','already-cancelled') ORDER BY id
    `).map(row => ({ ...row })), terminalSnapshot);
  } finally {
    reopened.close();
  }
});

test('迁移后的旧交接项不会随下一条目标 Agent 消息静默注入', { timeout: 20_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-handoff-no-send-')));
  let runtime;
  t.after(async () => {
    if (runtime) await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });
  const initial = new Store(home);
  let sessionId;
  try {
    sessionId = initial.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: '不静默补发' }).id;
    initial.append(sessionId, 'user', 'user_message', { content: '旧历史问题', turnId: 'old-turn' });
    initial.append(sessionId, 'assistant', 'assistant_message', { content: '旧历史回答', turnId: 'old-turn' });
    insertSelection(initial, {
      id: 'legacy-pending-attachment', sessionId, status: 'pending',
      payload: { attachment: { id: oldAttachmentId, kind: 'file', name: '旧附件.txt', mime: 'text/plain', size: 3 } },
    });
    insertSelection(initial, {
      id: 'legacy-sending-excerpt', sessionId, kind: 'excerpt', status: 'sending', turnId: 'old-turn',
      payload: { excerpt: oldSelectedContext, role: 'user' },
    });
    initial.run('DELETE FROM app_settings WHERE key=?', markerKey);
  } finally {
    initial.close();
  }

  const requests = [];
  const codex = {
    id: 'codex', name: 'Codex',
    async probe(config) { return { id: 'codex', defaultModel: config.defaultModel || 'small' }; },
    async run(request, callbacks) {
      requests.push({
        content: request.input.content,
        attachments: request.input.attachments ?? [],
        handoffPrefix: request.handoffPrefix ?? '',
        systemAppend: request.systemAppend ?? '',
      });
      callbacks.bind('codex-thread');
      callbacks.delivered?.();
      callbacks.emit('text_delta', { delta: '完成' });
    },
  };
  runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [codex] });
  const { baseUrl, token } = runtime.config;
  const api = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000),
  })).json();
  assert.equal((await api('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath })).code, 0);
  const accepted = await api(`/sessions/${sessionId}/messages`, 'POST', { harnessId: 'codex', content: '新消息' });
  assert.equal(accepted.code, 0, accepted.message);
  let terminal;
  for (let attempt = 0; attempt < 100; attempt++) {
    const { data: events } = await api(`/sessions/${sessionId}/events`);
    terminal = events.find(event => event.payload.turnId === accepted.data.turnId &&
      ['turn_completed', 'turn_error'].includes(event.type));
    if (terminal) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(terminal?.type, 'turn_completed');
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].attachments, []);
  assert.doesNotMatch(requests[0].handoffPrefix, new RegExp(oldSelectedContext, 'u'));
  assert.doesNotMatch(requests[0].systemAppend, /旧附件\.txt: /u);
  // 旧项仍以 paused 在卡上可见待用户处置，但没有 pending 项会被注入。
  const card = (await api(`/sessions/${sessionId}/handoff-card?harnessId=codex`)).data;
  assert.equal(card.pending.filter(item => item.status === 'pending').length, 0);
  assert.equal(card.pending.filter(item => item.status === 'paused').length, 2);
});

test('待处理的 harness_switched 只返回最新且尚未产生结果的切换', t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-handoff-switch-lookup-'));
  cleanupHome(t, home);
  const store = new Store(home);
  try {
    const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: '切换查询' }).id;
    const scope = { sessionId, modelId: 'model-a', handoffMode: 'full_handoff' };
    const first = store.append(sessionId, 'system', 'harness_switched', {
      ...scope, fromHarness: 'claude-code', toHarness: 'codex',
    });
    assert.deepEqual(store.pendingHarnessSwitch(sessionId, 'codex'), {
      eventId: first,
      payload: { ...scope, fromHarness: 'claude-code', toHarness: 'codex' },
    });
    store.append(sessionId, 'system', 'harness_handoff_result', {
      sessionId, turnId: 't1', fromHarness: 'claude-code', toHarness: 'codex', modelId: 'model-a',
      handoffMode: 'full_handoff', outcome: 'new_thread', contextInjected: true, selectionEventId: first,
    });
    assert.equal(store.pendingHarnessSwitch(sessionId, 'codex'), undefined);

    const second = store.append(sessionId, 'system', 'harness_switched', {
      ...scope, fromHarness: 'claude-code', toHarness: 'codex', providerId: 'provider-a', handoffId: 'handoff-2',
    });
    assert.equal(store.pendingHarnessSwitch(sessionId, 'codex')?.eventId, second);
    store.append(sessionId, 'system', 'harness_handoff_result', {
      sessionId, turnId: 't2', fromHarness: 'claude-code', toHarness: 'codex', modelId: 'model-a',
      providerId: 'provider-a', handoffMode: 'full_handoff', outcome: 'resumed', contextInjected: false,
      handoffId: 'handoff-2', selectionEventId: 'another-event',
    });
    assert.equal(store.pendingHarnessSwitch(sessionId, 'codex'), undefined);

    store.append(sessionId, 'system', 'harness_switched', {
      sessionId, fromHarness: 'codex', toHarness: 'claude-code', modelId: 'model-a', handoffMode: 'full_handoff',
    });
    assert.equal(store.pendingHarnessSwitch(sessionId, 'codex'), undefined);
    const changedModel = store.append(sessionId, 'system', 'harness_switched', {
      sessionId, fromHarness: 'claude-code', toHarness: 'codex', modelId: 'model-b', handoffMode: 'full_handoff',
    });
    assert.equal(store.pendingHarnessSwitch(sessionId, 'codex')?.eventId, changedModel);
    const changedProvider = store.append(sessionId, 'system', 'harness_switched', {
      sessionId, fromHarness: 'claude-code', toHarness: 'codex', modelId: 'model-a',
      providerId: 'provider-b', handoffMode: 'full_handoff',
    });
    assert.equal(store.pendingHarnessSwitch(sessionId, 'codex')?.eventId, changedProvider);
  } finally {
    store.close();
  }
});

test('conversationEvents 补齐交接所需的轻量终止、任务、工具参数与验证结果投影', t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-handoff-projection-'));
  cleanupHome(t, home);
  const store = new Store(home);
  try {
    const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: '投影完整性' }).id;
    const huge = '不应载入'.repeat(20_000);
    store.append(sessionId, 'system', 'turn_completed', {
      sessionId, turnId: 't-completed', finishReason: 'stop', stats: { raw: huge },
    });
    store.append(sessionId, 'system', 'turn_completed', {
      sessionId, turnId: 't-aborted', finishReason: 'aborted', stepLimitReached: true, raw: huge,
    });
    store.append(sessionId, 'system', 'turn_error', {
      sessionId, turnId: 't-error', code: 50001, message: '模型调用失败', interrupted: true,
      recoverable: false, raw: huge,
    });
    store.append(sessionId, 'system', 'task_completed', {
      sessionId, turnId: 't-task', taskId: 'task-done', task: {
        id: 'task-done', parentTurnId: 't-task', role: 'reviewer', status: 'completed',
        summary: '代码审查完成', errorMessage: '无', taskPrompt: huge,
        files: [{ filePath: 'src/a.ts', diffText: huge }],
      },
    });
    store.append(sessionId, 'system', 'task_discarded', {
      sessionId, taskId: 'task-dropped', task: {
        id: 'task-dropped', parentTurnId: 't-parent', role: 'backend', status: 'discarded',
        summary: '方案已废弃', errorMessage: '用户取消', taskPrompt: huge,
        files: [{ filePath: 'src/b.ts', diffText: huge }],
      },
    });
    const call = store.append(sessionId, 'tool', 'tool_call', {
      sessionId, turnId: 't-tools', callId: 'call-1', toolName: 'run_shell',
      args: {
        command: 'npm test', timeoutMs: 120_000, verbose: false, content: huge,
        nested: { raw: huge }, extra: { raw: huge }, ignored: Array.from({ length: 10 }, () => huge),
      },
      riskLevel: 'L3',
    });
    store.append(sessionId, 'tool', 'tool_call', {
      sessionId, turnId: 't-tools', callId: 'call-bash', toolName: 'Bash',
      args: { type: 'commandExecution', command: ['bash', '-lc', 'npm run build'] },
      riskLevel: 'L3',
    });
    store.append(sessionId, 'tool', 'tool_call', {
      sessionId, turnId: 't-tools', callId: 'call-empty-command', toolName: 'run_shell',
      args: { command: '   ', cmd: 'npm run lint' },
      riskLevel: 'L3',
    });
    store.append(sessionId, 'tool', 'tool_result', {
      sessionId, turnId: 't-tools', callId: 'call-bash', toolName: 'Bash', ok: true,
      summary: '工具执行完成', output: { exitCode: 0, status: 'completed' },
    });
    store.append(sessionId, 'tool', 'tool_result', {
      sessionId, turnId: 't-tools', callId: 'call-1', toolName: 'run_shell', ok: false, code: 42,
      summary: '命令执行失败', output: {
        exitCode: 2, exit_code: 2, status: 'failed', timedOut: false, summary: '测试未通过',
        aggregatedOutput: '测试失败输出', stdout: huge,
      },
    });
    store.append(sessionId, 'tool', 'tool_result', {
      sessionId, turnId: 't-tools', callId: 'call-2', toolName: 'run_project_action', ok: true,
      summary: '项目验证通过', output: {
        status: 'passed', exitCode: 0, timedOut: false, summary: 'Maven 测试通过', logExcerpt: huge,
      },
    });
    store.append(sessionId, 'tool', 'tool_result', {
      sessionId, turnId: 't-tools', callId: 'call-3', toolName: 'read_file', ok: true,
      summary: '读取大文件', output: huge,
    });
    for (const [index, item] of [
      { output: { command: 'npm test', exitCode: 0, status: 'passed' } },
      { output: { commandPreview: 'npm run lint', exitCode: 0, status: 'passed' } },
      { output: { cmd: 'npm run build', exitCode: 0, status: 'passed' } },
      { command: 'cargo test', output: { command: 'cargo test', exitCode: 0, status: 'passed' } },
      { command: '   ', output: { command: 'pytest', exitCode: 0, status: 'passed' } },
      { command: '\t', output: { command: 'python -m pytest', exitCode: 0, status: 'passed' } },
      { command: '\u3000', output: { cmd: 'go test ./...', exitCode: 0, status: 'passed' } },
      { command: '\n', output: { command: ['node', '--test'], exitCode: 0, status: 'passed' } },
    ].entries()) {
      store.append(sessionId, 'tool', 'tool_result', {
        sessionId, turnId: 't-tools', callId: 'call-output-' + index, toolName: 'run_shell', ok: true,
        summary: '结果侧命令', output: item.output,
        ...(item.command !== undefined ? { command: item.command } : {}),
      });
    }

    const projected = store.conversationEvents(sessionId);
    assert.equal(projected.some(event => event.type === 'tool_result' && event.payload.toolName === 'read_file'), false);
    assert.doesNotMatch(JSON.stringify(projected), /不应载入/u);
    assert.ok(JSON.stringify(projected).length < 20_000);

    const completed = projected.filter(event => event.type === 'turn_completed');
    assert.deepEqual(completed.map(event => event.payload), [
      { turnId: 't-completed', finishReason: 'stop' },
      { turnId: 't-aborted', finishReason: 'aborted', stepLimitReached: true },
    ]);
    const failed = projected.find(event => event.type === 'turn_error');
    assert.deepEqual(failed?.payload, {
      turnId: 't-error', code: 50001, message: '模型调用失败', interrupted: true, recoverable: false,
    });
    const completedTask = projected.find(event => event.type === 'task_completed');
    assert.deepEqual(completedTask?.payload, {
      turnId: 't-task', taskId: 'task-done',
      task: {
        id: 'task-done', summary: '代码审查完成', role: 'reviewer', status: 'completed',
        errorMessage: '无', parentTurnId: 't-task',
      },
    });
    const discardedTask = projected.find(event => event.type === 'task_discarded');
    assert.deepEqual(discardedTask?.payload, {
      turnId: 't-parent', taskId: 'task-dropped',
      task: {
        id: 'task-dropped', summary: '方案已废弃', role: 'backend', status: 'discarded',
        errorMessage: '用户取消', parentTurnId: 't-parent',
      },
    });
    const toolCall = projected.find(event => event.type === 'tool_call');
    assert.equal(toolCall?.payload.toolName, 'run_shell');
    assert.equal(toolCall?.payload.callId, 'call-1');
    assert.equal(toolCall?.payload.argsRef, call);
    assert.deepEqual(toolCall?.payload.args, {
      command: 'npm test', timeoutMs: 120_000, verbose: false,
    });
    const bashCall = projected.find(event => event.type === 'tool_call' && event.payload.callId === 'call-bash');
    assert.equal(bashCall?.payload.toolName, 'Bash');
    assert.equal(bashCall?.payload.args.command, '["bash","-lc","npm run build"]');
    const emptyCommandCall = projected.find(event => event.type === 'tool_call' && event.payload.callId === 'call-empty-command');
    assert.equal(emptyCommandCall?.payload.args.command, 'npm run lint');
    const bashResult = projected.find(event => event.type === 'tool_result' && event.payload.callId === 'call-bash');
    assert.equal(bashResult?.payload.toolName, 'Bash');
    assert.equal(bashResult?.payload.output.exitCode, 0);
    const shellResult = projected.find(event => event.type === 'tool_result' && event.payload.callId === 'call-1');
    assert.deepEqual(shellResult?.payload, {
      turnId: 't-tools', callId: 'call-1', toolName: 'run_shell', ok: false, code: 42,
      summary: '命令执行失败',
      output: {
        exitCode: 2, exit_code: 2, status: 'failed', timedOut: false,
        summary: '测试未通过', aggregatedOutput: '测试失败输出',
      },
    });
    const projectResult = projected.find(event => event.type === 'tool_result' && event.payload.callId === 'call-2');
    assert.equal(projectResult?.payload.ok, true);
    assert.deepEqual(projectResult?.payload.output, {
      exitCode: 0, status: 'passed', timedOut: false, summary: 'Maven 测试通过',
    });
    const outputResults = projected.filter(event =>
      event.type === 'tool_result' && event.payload.callId?.startsWith('call-output-'));
    assert.equal(outputResults[0].payload.output.command, 'npm test');
    assert.equal(outputResults[1].payload.output.commandPreview, 'npm run lint');
    assert.equal(outputResults[2].payload.output.cmd, 'npm run build');
    assert.equal(outputResults[3].payload.command, 'cargo test');
    assert.equal(outputResults[4].payload.command, '   ');
    assert.equal(outputResults[4].payload.output.command, 'pytest');
    assert.equal(outputResults[5].payload.command, '\t');
    assert.equal(outputResults[5].payload.output.command, 'python -m pytest');
    assert.equal(outputResults[6].payload.command, '\u3000');
    assert.equal(outputResults[6].payload.output.cmd, 'go test ./...');
    assert.equal(outputResults[7].payload.output.command, '["node","--test"]');
    const blankCommandResult = outputResults[5];
    const beforeBlank = projected.filter(event => event.seq < blankCommandResult.seq);
    const rebuilt = new HandoffBuilder().build(
      { summaryText: null, compactedBeforeSeq: 0 },
      { externalSessionId: 'thread', lastSyncedSeq: beforeBlank.at(-1).seq },
      [...beforeBlank, blankCommandResult],
    );
    assert.equal(rebuilt.mode, 'delta_handoff');
    assert.match(rebuilt.prefix, /python -m pytest/u);
    assert.match(rebuilt.prefix, /通过/u);
  } finally {
    store.close();
  }
});

test('conversationEvents 先对完整字段脱敏，再按字节裁剪摘要与错误信息', t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-handoff-redaction-'));
  cleanupHome(t, home);
  const previousSecret = process.env.CREAONE_HANDOFF_TEST_SECRET;
  const secret = 'boundary-env-secret-value';
  process.env.CREAONE_HANDOFF_TEST_SECRET = secret;
  t.after(() => {
    if (previousSecret === undefined) delete process.env.CREAONE_HANDOFF_TEST_SECRET;
    else process.env.CREAONE_HANDOFF_TEST_SECRET = previousSecret;
  });

  const store = new Store(home);
  try {
    const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: '脱敏边界' }).id;
    const uriBoundary = '前'.repeat(2_000 - 'https://alice:supersecret'.length) +
      'https://alice:supersecret@example.com/path';
    const envBoundary = '后'.repeat(2_000 - secret.length) + secret + '-suffix';
    store.append(sessionId, 'tool', 'tool_result', {
      sessionId, turnId: 't-redact', callId: 'redact-call', toolName: 'Bash', ok: false,
      output: { exitCode: 1, summary: uriBoundary },
    });
    store.append(sessionId, 'system', 'turn_error', {
      sessionId, turnId: 't-redact', code: 50001, message: envBoundary,
    });

    const projected = store.conversationEvents(sessionId);
    const summary = projected.find(event => event.type === 'tool_result')?.payload.output?.summary;
    const message = projected.find(event => event.type === 'turn_error')?.payload.message;
    assert.equal(typeof summary, 'string');
    assert.equal(typeof message, 'string');
    assert.doesNotMatch(summary, /alice:supersecret/u);
    assert.doesNotMatch(message, /boundary-env-secret-value/u);
    assert.match(summary, /\[已隐藏\]/u);
    assert.match(message, /\[已隐藏\]/u);
    assert.ok(Buffer.byteLength(summary, 'utf8') <= 2_000);
    assert.ok(Buffer.byteLength(message, 'utf8') <= 2_000);
  } finally {
    store.close();
  }
});

test('sending 交接孤儿仅有用户消息时对账回 pending 并可重新 claim', t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-handoff-sending-orphan-'));
  const store = new Store(home);
  cleanupHome(t, home, () => store.close());
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: 'sending 孤儿' }).id;
  store.append(sessionId, 'user', 'user_message', { turnId: 'orphan-turn', content: '已落库但未确认送达' });
  insertSelection(store, {
    id: 'orphan-only-user', sessionId, kind: 'excerpt', status: 'sending', turnId: 'orphan-turn',
    payload: { excerpt: '已落库但未确认送达', role: 'user' },
  });

  store.recoverSendingHandoffSelections(sessionId);
  const recovered = store.handoffSelection(sessionId, 'codex', 'orphan-only-user');
  assert.equal(recovered.status, 'pending');
  assert.equal(recovered.turnId, null);

  store.claimPendingHandoffSelections(sessionId, 'codex', ['orphan-only-user'], 'retry-turn');
  const claimed = store.handoffSelection(sessionId, 'codex', 'orphan-only-user');
  assert.equal(claimed.status, 'sending');
  assert.equal(claimed.turnId, 'retry-turn');
});

test('sending 交接孤儿按完成与报错证据分级对账且重复执行幂等', t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-handoff-sending-evidence-'));
  const store = new Store(home);
  cleanupHome(t, home, () => store.close());
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: 'sending 证据分级' }).id;
  store.append(sessionId, 'user', 'user_message', { turnId: 'done-turn', content: '已完成轮次' });
  store.append(sessionId, 'system', 'turn_completed', { sessionId, turnId: 'done-turn' });
  store.append(sessionId, 'user', 'user_message', { turnId: 'assistant-turn', content: '已有助手产出' });
  store.append(sessionId, 'assistant', 'assistant_message', { turnId: 'assistant-turn', content: '助手回复' });
  store.append(sessionId, 'user', 'user_message', { turnId: 'error-turn', content: '报错轮次' });
  store.append(sessionId, 'system', 'turn_error', { sessionId, turnId: 'error-turn', code: 50001, message: '失败' });
  for (const [id, turnId] of [
    ['orphan-done', 'done-turn'],
    ['orphan-assistant', 'assistant-turn'],
    ['orphan-error', 'error-turn'],
  ]) {
    insertSelection(store, {
      id, sessionId, kind: 'excerpt', status: 'sending', turnId,
      payload: { excerpt: '交接摘录', role: 'user' },
    });
  }

  store.recoverSendingHandoffSelections();
  const snapshot = () => Object.fromEntries(['orphan-done', 'orphan-assistant', 'orphan-error'].map(id => {
    const row = store.handoffSelection(sessionId, 'codex', id);
    return [id, { status: row.status, turnId: row.turnId, deliveredAt: row.deliveredAt }];
  }));
  const first = snapshot();
  assert.equal(first['orphan-done'].status, 'delivered');
  assert.ok(first['orphan-done'].deliveredAt);
  assert.equal(first['orphan-assistant'].status, 'delivered');
  assert.ok(first['orphan-assistant'].deliveredAt);
  assert.deepEqual(first['orphan-error'], { status: 'pending', turnId: null, deliveredAt: null });

  store.recoverSendingHandoffSelections();
  assert.deepEqual(snapshot(), first);
});

test('旧库 delivered 游标按 completed 回填，save 传小值不回退且换线程收敛 completed', t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-delivered-cursor-migration-'));
  const initial = new Store(home);
  const sessionId = initial.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: '双游标迁移' }).id;
  initial.saveHarnessBinding(sessionId, 'codex', {
    externalSessionId: 'thread-old', lastSyncedSeq: 7, receiverVersion: 0,
  });
  // 模拟双游标上线前的旧库：整列不存在，重启迁移应补列并以 completed 回填 delivered。
  initial.run('ALTER TABLE session_harness_bindings DROP COLUMN delivered_through_seq');
  initial.close();

  const store = new Store(home);
  cleanupHome(t, home, () => store.close());
  assert.deepEqual(
    (({ externalSessionId, lastSyncedSeq, deliveredThroughSeq }) =>
      ({ externalSessionId, lastSyncedSeq, deliveredThroughSeq }))(store.harnessBinding(sessionId, 'codex')),
    { externalSessionId: 'thread-old', lastSyncedSeq: 7, deliveredThroughSeq: 7 },
  );

  store.saveHarnessBinding(sessionId, 'codex', {
    externalSessionId: 'thread-old', lastSyncedSeq: 10, deliveredThroughSeq: 12, receiverVersion: 0,
  });
  store.saveHarnessBinding(sessionId, 'codex', {
    externalSessionId: 'thread-old', lastSyncedSeq: 10, deliveredThroughSeq: 3, receiverVersion: 0,
  });
  assert.equal(store.harnessBinding(sessionId, 'codex').deliveredThroughSeq, 12);

  store.recordHarnessDelivery(sessionId, 'codex', {
    externalSessionId: 'thread-old', deliveredThroughSeq: 11, receiverVersion: 0,
  });
  assert.deepEqual(
    (({ lastSyncedSeq, deliveredThroughSeq }) => ({ lastSyncedSeq, deliveredThroughSeq }))(
      store.harnessBinding(sessionId, 'codex')),
    { lastSyncedSeq: 10, deliveredThroughSeq: 12 },
  );
  store.recordHarnessDelivery(sessionId, 'codex', {
    externalSessionId: 'thread-new', deliveredThroughSeq: 8, receiverVersion: 0,
  });
  assert.deepEqual(
    (({ externalSessionId, lastSyncedSeq, deliveredThroughSeq }) =>
      ({ externalSessionId, lastSyncedSeq, deliveredThroughSeq }))(store.harnessBinding(sessionId, 'codex')),
    { externalSessionId: 'thread-new', lastSyncedSeq: 8, deliveredThroughSeq: 8 },
  );
});

test('送达游标已落盘但交接状态未确认时对账收敛为已送达，不回 pending 重发', t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-handoff-delivered-crash-'));
  const store = new Store(home);
  cleanupHome(t, home, () => store.close());
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: '送达崩溃窗口' }).id;
  store.append(sessionId, 'user', 'user_message', { turnId: 'delivered-turn', content: '已送达轮次原文' });
  const deliveredUserSeq = store.latestEventSeq(sessionId);
  store.append(sessionId, 'user', 'user_message', { turnId: 'uncovered-turn', content: '游标未覆盖轮次原文' });
  insertSelection(store, {
    id: 'cursor-covered', sessionId, kind: 'excerpt', status: 'sending', turnId: 'delivered-turn',
    payload: { excerpt: '已送达的交接摘录', role: 'user' },
  });
  insertSelection(store, {
    id: 'cursor-uncovered', sessionId, kind: 'excerpt', status: 'sending', turnId: 'uncovered-turn',
    payload: { excerpt: '未确认送达的交接摘录', role: 'user' },
  });
  // 模拟崩溃窗口：精确轮次的 delivered 游标已同步落盘，交接状态的异步写入未执行。
  store.recordHarnessDelivery(sessionId, 'codex', {
    externalSessionId: 'codex-thread', deliveredThroughSeq: deliveredUserSeq, receiverVersion: 0,
  });

  store.recoverSendingHandoffSelections(sessionId);
  const covered = store.handoffSelection(sessionId, 'codex', 'cursor-covered');
  assert.equal(covered.status, 'delivered');
  assert.equal(covered.turnId, 'delivered-turn');
  assert.ok(covered.deliveredAt);
  // 游标未覆盖该轮用户消息时仍按无送达证据处理，回 pending 可重新 claim。
  const uncovered = store.handoffSelection(sessionId, 'codex', 'cursor-uncovered');
  assert.deepEqual(
    { status: uncovered.status, turnId: uncovered.turnId, deliveredAt: uncovered.deliveredAt },
    { status: 'pending', turnId: null, deliveredAt: null },
  );

  store.recoverSendingHandoffSelections(sessionId);
  assert.equal(store.handoffSelection(sessionId, 'codex', 'cursor-covered').status, 'delivered');
});

test('送达回执与交接状态同一事务提交，交接写入失败时游标不落盘', t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-handoff-delivery-atomic-'));
  const store = new Store(home);
  cleanupHome(t, home, () => store.close());
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: '送达原子提交' }).id;
  store.append(sessionId, 'user', 'user_message', { turnId: 'atomic-turn', content: '原子送达轮次' });
  const userSeq = store.latestEventSeq(sessionId);
  insertSelection(store, {
    id: 'atomic-selection', sessionId, kind: 'excerpt', status: 'sending', turnId: 'atomic-turn',
    payload: { excerpt: '原子交接摘录', role: 'user' },
  });

  store.run(`CREATE TRIGGER fail_handoff_delivered BEFORE UPDATE ON session_handoff_selections
    WHEN NEW.status = 'delivered'
    BEGIN SELECT RAISE(ABORT, 'simulated handoff delivered failure'); END`);
  assert.throws(() => store.recordHarnessDelivery(sessionId, 'codex', {
    externalSessionId: 'codex-thread', deliveredThroughSeq: userSeq, receiverVersion: 0,
  }, { selectedIds: ['atomic-selection'], turnId: 'atomic-turn' }),
  /simulated handoff delivered failure/u);
  // 同一事务：交接状态写失败时 delivered 游标也不得单独落盘，反之亦然。
  assert.equal(store.harnessBinding(sessionId, 'codex'), undefined);
  assert.equal(store.handoffSelection(sessionId, 'codex', 'atomic-selection').status, 'sending');

  store.run('DROP TRIGGER fail_handoff_delivered');
  store.recordHarnessDelivery(sessionId, 'codex', {
    externalSessionId: 'codex-thread', deliveredThroughSeq: userSeq, receiverVersion: 0,
  }, { selectedIds: ['atomic-selection'], turnId: 'atomic-turn' });
  assert.equal(store.harnessBinding(sessionId, 'codex').deliveredThroughSeq, userSeq);
  const delivered = store.handoffSelection(sessionId, 'codex', 'atomic-selection');
  assert.equal(delivered.status, 'delivered');
  assert.ok(delivered.deliveredAt);
});

test('outcome_unknown 交接项对账与释放均保留待核对，确知未送达才回 pending', t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-handoff-unknown-'));
  const store = new Store(home);
  cleanupHome(t, home, () => store.close());
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: '送达未知' }).id;
  const unknownError = turnId => store.append(sessionId, 'system', 'turn_error', {
    sessionId, turnId, code: 50001, message: '引擎断开，结果未知',
    outcomeStatus: 'outcome_unknown', errorCategory: 'outcome_unknown', sideEffectsObserved: true,
  });
  // 对账路径：sending + outcome_unknown，无送达证据也不得回 pending 重发。
  store.append(sessionId, 'user', 'user_message', { turnId: 'unknown-turn', content: '结果未知轮次' });
  unknownError('unknown-turn');
  // 进程内释放路径：轮末 finally release 同样不得把送达未知当未送达。
  store.append(sessionId, 'user', 'user_message', { turnId: 'unknown-release-turn', content: '释放时结果未知' });
  unknownError('unknown-release-turn');
  // 确知未送达：明确失败且确认零执行，仍回 pending 可重新 claim。
  store.append(sessionId, 'user', 'user_message', { turnId: 'failed-turn', content: '明确失败轮次' });
  store.append(sessionId, 'system', 'turn_error', {
    sessionId, turnId: 'failed-turn', code: 50001, message: '发送前断开',
    outcomeStatus: 'failed', confirmedZeroExecution: true,
  });
  store.append(sessionId, 'user', 'user_message', { turnId: 'failed-release-turn', content: '释放时明确失败' });
  store.append(sessionId, 'system', 'turn_error', {
    sessionId, turnId: 'failed-release-turn', code: 50001, message: '发送前断开',
    outcomeStatus: 'failed', confirmedZeroExecution: true,
  });
  // 已有助手产出证明送达时，送达证据优先于 outcome_unknown 收敛为 delivered。
  store.append(sessionId, 'user', 'user_message', { turnId: 'unknown-delivered-turn', content: '已有产出轮次' });
  store.append(sessionId, 'assistant', 'assistant_message', { turnId: 'unknown-delivered-turn', content: '助手回复' });
  unknownError('unknown-delivered-turn');
  for (const [id, turnId] of [
    ['unknown-orphan', 'unknown-turn'],
    ['unknown-release', 'unknown-release-turn'],
    ['failed-orphan', 'failed-turn'],
    ['failed-release', 'failed-release-turn'],
    ['unknown-delivered', 'unknown-delivered-turn'],
  ]) {
    insertSelection(store, {
      id, sessionId, kind: 'excerpt', status: 'sending', turnId,
      payload: { excerpt: '交接摘录', role: 'user' },
    });
  }

  store.releaseSendingHandoffSelections(sessionId, ['unknown-release', 'failed-release'], 'unknown-release-turn');
  store.releaseSendingHandoffSelections(sessionId, ['failed-release'], 'failed-release-turn');
  store.recoverSendingHandoffSelections(sessionId);

  const unknown = store.handoffSelection(sessionId, 'codex', 'unknown-orphan');
  assert.equal(unknown.status, 'paused', 'outcome_unknown 对账后保留待核对，不得回 pending');
  assert.equal(unknown.turnId, 'unknown-turn', '保留轮次证据供核对');
  assert.equal(unknown.deliveredAt, null);
  assert.equal(store.handoffSelection(sessionId, 'codex', 'unknown-release').status, 'paused',
    'outcome_unknown 释放后保留待核对，不得回 pending');
  assert.deepEqual(
    (({ status, turnId }) => ({ status, turnId }))(store.handoffSelection(sessionId, 'codex', 'failed-orphan')),
    { status: 'pending', turnId: null },
  );
  assert.deepEqual(
    (({ status, turnId }) => ({ status, turnId }))(store.handoffSelection(sessionId, 'codex', 'failed-release')),
    { status: 'pending', turnId: null },
  );
  assert.equal(store.handoffSelection(sessionId, 'codex', 'unknown-delivered').status, 'delivered');
  // 待核对项在卡上可见，但不进入下次发送规划（只消费 pending），也不能被 claim。
  assert.deepEqual(
    store.pendingHandoffSelections(sessionId, 'codex')
      .filter(item => item.status === 'pending').map(item => item.id).sort(),
    ['failed-orphan', 'failed-release'],
  );
  assert.deepEqual(
    store.pendingHandoffSelections(sessionId, 'codex')
      .filter(item => item.status === 'paused').map(item => item.id).sort(),
    ['unknown-orphan', 'unknown-release'],
  );
  assert.throws(
    () => store.claimPendingHandoffSelections(sessionId, 'codex', ['unknown-orphan'], 'next-turn'),
    /暂停|待核对/u,
  );
  store.recoverSendingHandoffSelections(sessionId);
  assert.equal(store.handoffSelection(sessionId, 'codex', 'unknown-orphan').status, 'paused', '重复对账幂等');
});

test('重启对账后 outcome_unknown 交接摘录不随下一条消息重复注入', { timeout: 20_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-handoff-unknown-no-send-')));
  let runtime;
  t.after(async () => {
    if (runtime) await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });
  const excerpt = '送达未知摘录不得重复注入';
  const initial = new Store(home);
  let sessionId;
  try {
    sessionId = initial.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: '送达未知不重发' }).id;
    initial.append(sessionId, 'user', 'user_message', { content: '旧历史问题', turnId: 'old-turn' });
    initial.append(sessionId, 'assistant', 'assistant_message', { content: '旧历史回答', turnId: 'old-turn' });
    initial.append(sessionId, 'user', 'user_message', { content: '结果未知的问题', turnId: 'unknown-turn' });
    initial.append(sessionId, 'system', 'turn_started', { sessionId, turnId: 'unknown-turn' });
    initial.append(sessionId, 'system', 'turn_error', {
      sessionId, turnId: 'unknown-turn', code: 50001, message: '引擎断开，结果未知',
      outcomeStatus: 'outcome_unknown', errorCategory: 'outcome_unknown', sideEffectsObserved: true,
    });
    insertSelection(initial, {
      id: 'unknown-excerpt', sessionId, kind: 'excerpt', status: 'sending', turnId: 'unknown-turn',
      payload: { excerpt, role: 'user' },
    });
  } finally {
    initial.close();
  }

  const requests = [];
  const codex = {
    id: 'codex', name: 'Codex',
    async probe(config) { return { id: 'codex', defaultModel: config.defaultModel || 'small' }; },
    async run(request, callbacks) {
      requests.push({
        content: request.input.content,
        attachments: request.input.attachments ?? [],
        handoffPrefix: request.handoffPrefix ?? '',
        systemAppend: request.systemAppend ?? '',
      });
      callbacks.bind('codex-thread');
      callbacks.delivered?.();
      callbacks.emit('text_delta', { delta: '完成' });
    },
  };
  runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [codex] });
  const { baseUrl, token } = runtime.config;
  const api = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000),
  })).json();
  assert.equal((await api('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath })).code, 0);
  const accepted = await api(`/sessions/${sessionId}/messages`, 'POST', { harnessId: 'codex', content: '新消息' });
  assert.equal(accepted.code, 0, accepted.message);
  let terminal;
  for (let attempt = 0; attempt < 100; attempt++) {
    const { data: events } = await api(`/sessions/${sessionId}/events`);
    terminal = events.find(event => event.payload.turnId === accepted.data.turnId &&
      ['turn_completed', 'turn_error'].includes(event.type));
    if (terminal) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(terminal?.type, 'turn_completed');
  assert.equal(requests.length, 1);
  assert.doesNotMatch(requests[0].handoffPrefix, new RegExp(excerpt, 'u'));
  assert.doesNotMatch(requests[0].systemAppend, new RegExp(excerpt, 'u'));
  const card = (await api(`/sessions/${sessionId}/handoff-card?harnessId=codex`)).data;
  assert.deepEqual(card.pending.map(item => [item.id, item.status]), [['unknown-excerpt', 'paused']],
    '待核对项应在交接卡可见等待用户处置');
});

test('交接送达三态：已开始无回执无终态待核对，确知未送达回 pending，确认送达不重发', t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-handoff-three-state-'));
  const store = new Store(home);
  cleanupHome(t, home, () => store.close());
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: '交接三态' }).id;
  const seed = (id, turnId, events) => {
    store.append(sessionId, 'user', 'user_message', { turnId, content: id });
    for (const [type, payload] of events) {
      store.append(sessionId, type === 'assistant_message' ? 'assistant' : 'system', type,
        { sessionId, turnId, ...payload });
    }
    insertSelection(store, {
      id, sessionId, kind: 'excerpt', status: 'sending', turnId,
      payload: { excerpt: '交接摘录', role: 'user' },
    });
  };
  // 崩溃窗口：turn_started 已落、无送达回执、无错误终态，送达未知。
  seed('crash-orphan', 'crash-turn', [['turn_started', {}]]);
  seed('crash-release', 'crash-release-turn', [['turn_started', {}]]);
  // 已开始后普通断线：只有无分类的 turn_error，不能证明未送达。
  seed('plain-error', 'plain-error-turn', [
    ['turn_started', {}],
    ['turn_error', { code: 50001, message: '连接断开' }],
  ]);
  // 已开始后用户停止：aborted 终态同样不能证明未送达。
  seed('aborted', 'aborted-turn', [
    ['turn_started', {}],
    ['turn_completed', { finishReason: 'aborted' }],
  ]);
  // 确知未送达：引擎明确拒绝（auth），或确认零执行。
  seed('explicit-reject', 'reject-turn', [
    ['turn_started', {}],
    ['turn_error', {
      code: 40100, message: '认证失败', outcomeStatus: 'failed',
      errorCategory: 'auth', confirmedZeroExecution: false, sideEffectsObserved: false,
    }],
  ]);
  seed('zero-execution', 'zero-turn', [
    ['turn_started', {}],
    ['turn_error', {
      code: 50001, message: '发送前明确未发出', outcomeStatus: 'failed',
      errorCategory: 'unknown', confirmedZeroExecution: true,
    }],
  ]);
  // 未开始：claim 已落但 turn_started 未落，派发必在 turn_started 之后，确知未发出。
  seed('not-started', 'not-started-turn', []);
  // 确认送达：正常完成终态证明接收方已产出。
  seed('delivered-done', 'done-turn', [
    ['turn_started', {}],
    ['turn_completed', { finishReason: 'stop' }],
  ]);

  // 进程内 release 与启动对账同一三态语义。
  store.releaseSendingHandoffSelections(sessionId, ['crash-release'], 'crash-release-turn');
  store.recoverSendingHandoffSelections(sessionId);

  const state = id => {
    const row = store.handoffSelection(sessionId, 'codex', id);
    return { status: row.status, turnId: row.turnId };
  };
  assert.deepEqual(state('crash-orphan'), { status: 'paused', turnId: 'crash-turn' },
    '已开始无回执无终态必须待核对，不得回 pending 重复注入');
  assert.deepEqual(state('crash-release'), { status: 'paused', turnId: 'crash-release-turn' },
    '进程内 release 与启动对账同一语义');
  assert.deepEqual(state('plain-error'), { status: 'paused', turnId: 'plain-error-turn' });
  assert.deepEqual(state('aborted'), { status: 'paused', turnId: 'aborted-turn' },
    'aborted 终态不是送达证据，也不是未送达证据');
  assert.deepEqual(state('explicit-reject'), { status: 'pending', turnId: null },
    '明确拒绝可证明未送达，回 pending 自动恢复');
  assert.deepEqual(state('zero-execution'), { status: 'pending', turnId: null });
  assert.deepEqual(state('not-started'), { status: 'pending', turnId: null },
    'turn_started 未落即确知未发出');
  assert.equal(state('delivered-done').status, 'delivered');

  // 待核对项在交接卡可见（pending 列表带 paused 状态），但不进入发送规划的 pending 集合。
  const visible = store.pendingHandoffSelections(sessionId, 'codex');
  assert.deepEqual(visible.filter(item => item.status === 'paused').map(item => item.id).sort(),
    ['aborted', 'crash-orphan', 'crash-release', 'plain-error']);
  assert.deepEqual(visible.filter(item => item.status === 'pending').map(item => item.id).sort(),
    ['explicit-reject', 'not-started', 'zero-execution']);

  // 用户明确处置：重选回 pending 可重新 claim；放弃落 cancelled，不留死状态。
  store.reselectPausedHandoffSelection(sessionId, 'codex', 'crash-orphan');
  assert.deepEqual(state('crash-orphan'), { status: 'pending', turnId: null });
  store.cancelPendingHandoffSelection(sessionId, 'codex', 'plain-error');
  assert.equal(state('plain-error').status, 'cancelled');
  assert.throws(
    () => store.reselectPausedHandoffSelection(sessionId, 'codex', 'plain-error'),
    error => error.code === 40901,
  );
  store.recoverSendingHandoffSelections(sessionId);
  assert.equal(state('crash-release').status, 'paused', '重复对账幂等，不把待核对项放回 pending');
});

test('崩溃后已开始轮次的交接摘录与附件不随下一条消息重复注入，重选后只注入一次', { timeout: 20_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-handoff-crash-no-resend-')));
  let runtime;
  t.after(async () => {
    if (runtime) await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });
  const excerpt = '崩溃窗口摘录不得重复注入';
  const attachmentId = 'c'.repeat(24);
  const initial = new Store(home);
  let sessionId;
  try {
    sessionId = initial.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: '崩溃不重发' }).id;
    initial.append(sessionId, 'user', 'user_message', { content: '旧历史问题', turnId: 'old-turn' });
    initial.append(sessionId, 'assistant', 'assistant_message', { content: '旧历史回答', turnId: 'old-turn' });
    // 模拟进程崩溃：用户消息与 claim 已落、turn_started 已落，无回执无终态。
    initial.append(sessionId, 'user', 'user_message', { content: '崩溃轮次的问题', turnId: 'crash-turn' });
    initial.append(sessionId, 'system', 'turn_started', { sessionId, turnId: 'crash-turn' });
    insertSelection(initial, {
      id: 'crash-excerpt', sessionId, kind: 'excerpt', status: 'sending', turnId: 'crash-turn',
      payload: { excerpt, role: 'user' },
    });
    insertSelection(initial, {
      id: 'crash-attachment', sessionId, kind: 'attachment', status: 'sending', turnId: 'crash-turn',
      payload: { attachment: { id: attachmentId, kind: 'file', name: '崩溃附件.txt', mime: 'text/plain', size: 3 } },
    });
  } finally {
    initial.close();
  }

  const requests = [];
  const codex = {
    id: 'codex', name: 'Codex',
    async probe(config) { return { id: 'codex', defaultModel: config.defaultModel || 'small' }; },
    async run(request, callbacks) {
      requests.push({
        content: request.input.content,
        attachments: request.input.attachments ?? [],
        handoffPrefix: request.handoffPrefix ?? '',
        systemAppend: request.systemAppend ?? '',
      });
      callbacks.bind('codex-thread');
      callbacks.delivered?.();
      callbacks.emit('text_delta', { delta: '完成' });
    },
  };
  runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [codex] });
  const { baseUrl, token } = runtime.config;
  const api = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000),
  })).json();
  assert.equal((await api('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath })).code, 0);
  const sendAndWait = async content => {
    const accepted = await api(`/sessions/${sessionId}/messages`, 'POST', { harnessId: 'codex', content });
    assert.equal(accepted.code, 0, accepted.message);
    for (let attempt = 0; attempt < 100; attempt++) {
      const { data: events } = await api(`/sessions/${sessionId}/events`);
      const terminal = events.find(event => event.payload.turnId === accepted.data.turnId &&
        ['turn_completed', 'turn_error'].includes(event.type));
      if (terminal) return terminal;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('轮次未结束');
  };

  // 重启后下一条真实发送：摘录与附件都不重复注入。
  assert.equal((await sendAndWait('重启后新消息')).type, 'turn_completed');
  assert.doesNotMatch(requests.at(-1).handoffPrefix, new RegExp(excerpt, 'u'));
  assert.doesNotMatch(requests.at(-1).systemAppend, new RegExp(excerpt, 'u'));
  assert.deepEqual(requests.at(-1).attachments, []);

  // 交接卡可见待核对项；放弃附件、重选摘录后只注入一次。
  const card = (await api(`/sessions/${sessionId}/handoff-card?harnessId=codex`)).data;
  assert.deepEqual(card.pending.map(item => [item.id, item.status]).sort(),
    [['crash-attachment', 'paused'], ['crash-excerpt', 'paused']]);
  const discarded = await api(`/sessions/${sessionId}/handoff-cancel`, 'POST',
    { harnessId: 'codex', id: 'crash-attachment' });
  assert.equal(discarded.code, 0, discarded.message);
  const reselected = await api(`/sessions/${sessionId}/handoff-confirm`, 'POST',
    { harnessId: 'codex', kind: 'reselect', id: 'crash-excerpt' });
  assert.equal(reselected.code, 0, reselected.message);
  assert.deepEqual(reselected.data.pending.map(item => [item.id, item.status]),
    [['crash-excerpt', 'pending']]);

  assert.equal((await sendAndWait('重选后发送')).type, 'turn_completed');
  assert.match(requests.at(-1).handoffPrefix, new RegExp(excerpt, 'u'));
  assert.deepEqual(requests.at(-1).attachments, []);
  assert.equal((await api(`/sessions/${sessionId}/handoff-card?harnessId=codex`)).data.pending.length, 0);

  assert.equal((await sendAndWait('后续消息')).type, 'turn_completed');
  assert.doesNotMatch(requests.at(-1).handoffPrefix, new RegExp(excerpt, 'u'),
    '重选送达后不得再次注入');
});
