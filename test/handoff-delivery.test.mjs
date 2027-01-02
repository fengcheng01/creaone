import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { stream } from '../scripts/verify-smoke.mjs';
import { SessionRouter } from '../src/runtime/harnesses/session-router.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { Store } from '../src/storage/db.ts';
import { DatabaseWriter } from '../src/storage/database-writer.ts';
import { NATIVE_HARNESS, PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';

test('交接结果只在目标送达后产生，并区分新线程、续接与回退', { timeout: 40_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-handoff-delivery-'));
  const delayedStarted = Promise.withResolvers();
  const delayedRelease = Promise.withResolvers();
  const received = [];

  const fake = id => ({
    id,
    name: id,
    ...(id === 'pi' ? { resumeFallbackHandoff: true, deferredResumeFallback: true } : {}),
    ...(id === 'claude-code' ? { resumeFallbackHandoff: true } : {}),
    async probe(config) { return { id, defaultModel: config.defaultModel || 'fake-model' }; },
    async run(request, callbacks) {
      if (request.input.content === '原线程缺失') {
        assert.equal(request.resumeFallbackPrefix, undefined);
        await request.prepareResumeFallback();
        assert.equal(request.prepareResumeFallback, undefined);
        callbacks.resumeFallback();
      }
      received.push({
        harnessId: id,
        modelId: request.modelId,
        content: request.input.content,
        externalSessionId: request.externalSessionId,
        handoffPrefix: request.handoffPrefix ?? '',
        resumeFallbackPrefix: request.resumeFallbackPrefix ?? '',
      });
      if (request.input.content === '未送达') {
        callbacks.bind(id + '-thread');
        throw new Error('发送前断开');
      }
      if (request.input.content === '延迟送达') {
        callbacks.bind(id + '-thread');
        delayedStarted.resolve();
        await delayedRelease.promise;
        callbacks.delivered?.();
      } else if (request.input.content === '续接失败') {
        callbacks.resumeFallback?.();
        callbacks.bind(id + '-fallback-thread');
        callbacks.delivered?.();
      } else if (id === 'pi' && request.input.content === 'Pi 续接失败') {
        callbacks.resumeFallback?.();
        callbacks.bind('pi-fallback-thread');
        callbacks.delivered?.();
      } else {
        callbacks.bind(request.externalSessionId ?? id + '-thread');
        callbacks.delivered?.();
      }
      callbacks.emit('text_delta', { delta: id + ' 已完成' });
    },
  });

  const runtime = await startRuntime({
    host: createKeychain(),
    home,
    externalHarnesses: [fake('claude-code'), fake('codex'), fake('pi')],
  });
  t.after(async () => {
    delayedRelease.resolve();
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });

  const { baseUrl, token } = runtime.config;
  const api = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(12_000),
  })).json();

  for (const id of ['claude-code', 'codex', 'pi']) {
    assert.equal((await api('/harnesses/' + id + '/config', 'PATCH', {
      executablePath: process.execPath,
      defaultModel: 'fake-model',
    })).code, 0);
  }

  const { data: session } = await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
  const sessionPath = '/sessions/' + session.id;
  const events = async () => (await api(sessionPath + '/events')).data;
  const resultsFor = async (predicate = () => true) =>
    (await events()).filter(event => event.type === 'harness_handoff_result' && predicate(event.payload));
  const waitTerminal = async turnId => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const terminal = (await events()).find(event => event.payload.turnId === turnId &&
        (event.type === 'turn_completed' || event.type === 'turn_error'));
      if (terminal) return terminal;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('轮次未结束');
  };
  const send = async body => {
    const accepted = await api(sessionPath + '/messages', 'POST', body);
    assert.equal(accepted.code, 0, accepted.message);
    const terminal = await waitTerminal(accepted.data.turnId);
    return { turnId: accepted.data.turnId, terminal };
  };
  const switchTo = async (harnessId, fields = {}) => {
    const switched = await api(sessionPath + '/harness', 'POST', { harnessId, ...fields });
    assert.equal(switched.code, 0, switched.message);
    const selection = (await events()).filter(event => event.type === 'harness_switched').at(-1);
    assert.equal(selection.payload.toHarness, harnessId);
    return selection;
  };

  const seeded = await send({ harnessId: 'claude-code', content: '原始上下文：保留 claude 原线程' });
  assert.equal(seeded.terminal.type, 'turn_completed');
  const [seedResult] = await resultsFor(payload => payload.turnId === seeded.turnId);
  assert.equal(seedResult.payload.outcome, 'switched');
  assert.equal(seedResult.payload.contextInjected, false);

  const toCodex = await switchTo('codex', { modelId: 'model-1' });
  const changedModel = await api(sessionPath + '/harness', 'POST', { harnessId: 'codex', modelId: 'model-2' });
  assert.equal(changedModel.code, 0, changedModel.message);
  assert.equal(changedModel.data.switched, false);
  assert.equal((await events()).filter(event => event.type === 'harness_switched').at(-1).id, toCodex.id);
  assert.equal(toCodex.payload.handoffMode, 'full_handoff');
  assert.equal(typeof toCodex.payload.handoffId, 'string');
  assert.deepEqual(await resultsFor(payload => payload.handoffId === toCodex.payload.handoffId), []);

  const newThread = await send({ content: '在新线程继续' });
  assert.equal(newThread.terminal.type, 'turn_completed');
  const [newThreadResult] = await resultsFor(payload => payload.turnId === newThread.turnId);
  assert.equal(newThreadResult.payload.outcome, 'new_thread');
  assert.equal(newThreadResult.payload.contextInjected, true);
  assert.equal(newThreadResult.payload.handoffMode, 'full_handoff');
  assert.equal(newThreadResult.payload.handoffId, toCodex.payload.handoffId);
  assert.equal(newThreadResult.payload.selectionEventId, toCodex.id);
  assert.equal(newThreadResult.payload.modelId, 'model-2');
  assert.equal(received.at(-1).modelId, 'model-2');
  assert.equal(received.at(-1).externalSessionId, undefined);
  assert.match(received.at(-1).handoffPrefix, /原始上下文/u);

  const backToClaude = await switchTo('claude-code');
  assert.equal(backToClaude.payload.handoffMode, 'delta_handoff');
  assert.deepEqual(await resultsFor(payload => payload.handoffId === backToClaude.payload.handoffId), []);
  const resumed = await send({ content: '回到原线程' });
  assert.equal(resumed.terminal.type, 'turn_completed');
  const [resumedResult] = await resultsFor(payload => payload.turnId === resumed.turnId);
  assert.equal(resumedResult.payload.outcome, 'resumed');
  assert.equal(resumedResult.payload.handoffMode, 'delta_handoff');
  assert.equal(resumedResult.payload.contextInjected, true);
  assert.equal(received.at(-1).externalSessionId, 'claude-code-thread');
  assert.match(received.at(-1).handoffPrefix, /在新线程继续/u);

  await switchTo('codex');
  await send({ content: '再转一次' });
  const resumeAttempt = await switchTo('claude-code');
  const fallback = await send({ content: '续接失败' });
  assert.equal(fallback.terminal.type, 'turn_completed');
  const [fallbackResult] = await resultsFor(payload => payload.turnId === fallback.turnId);
  assert.equal(fallbackResult.payload.outcome, 'new_thread');
  assert.equal(fallbackResult.payload.fallbackReason, 'resume_failed');
  assert.equal(fallbackResult.payload.contextInjected, true);
  assert.equal(fallbackResult.payload.handoffMode, 'delta_handoff');
  assert.equal(fallbackResult.payload.selectionEventId, resumeAttempt.id);
  assert.equal(received.at(-1).externalSessionId, 'claude-code-thread');
  // Claude 已声明 resumeFallbackHandoff：续接轮必须预备含完整历史的回退前缀（不只是增量）。
  assert.match(received.at(-1).resumeFallbackPrefix, /原始上下文/u);
  assert.match(received.at(-1).resumeFallbackPrefix, /回到原线程/u);
  assert.match(received.at(-1).resumeFallbackPrefix, /再转一次/u);

  await switchTo('codex');
  await send({ content: '为失败重试做准备' });
  const retrySelection = await switchTo('claude-code');
  const unsent = await send({ content: '未送达' });
  assert.equal(unsent.terminal.type, 'turn_error');
  // 回退后绑定已换新：下一轮续接的是 fallback 线程，失效旧 ID 不再出现。
  assert.equal(received.at(-1).externalSessionId, 'claude-code-fallback-thread');
  assert.deepEqual(await resultsFor(payload => payload.turnId === unsent.turnId), []);
  const retried = await send({ content: '未送达后重试成功' });
  assert.equal(retried.terminal.type, 'turn_completed');
  const [retriedResult] = await resultsFor(payload => payload.turnId === retried.turnId);
  assert.equal(retriedResult.payload.outcome, 'resumed');
  assert.equal(retriedResult.payload.selectionEventId, retrySelection.id);
  assert.equal((await events()).filter(event => event.type === 'harness_switched' &&
    event.payload.toHarness === 'claude-code').at(-1).id, retrySelection.id);

  const delayedSelection = await switchTo('codex');
  const response = await fetch(baseUrl + sessionPath + '/stream', {
    headers: { Authorization: 'Bearer ' + token },
    signal: AbortSignal.timeout(15_000),
  });
  const delayed = await api(sessionPath + '/messages', 'POST', { content: '延迟送达' });
  assert.equal(delayed.code, 0, delayed.message);
  await delayedStarted.promise;
  assert.deepEqual(await resultsFor(payload => payload.turnId === delayed.data.turnId), []);
  assert.ok((await events()).some(event => event.payload.turnId === delayed.data.turnId && event.type === 'turn_started'));
  delayedRelease.resolve();

  const streamedResults = [];
  for await (const frame of stream(response)) {
    if (frame.data.turnId !== delayed.data.turnId) continue;
    if (frame.type === 'harness_handoff_result') streamedResults.push(frame.data);
    if (frame.type === 'turn_completed' || frame.type === 'turn_error') break;
  }
  assert.equal(streamedResults.length, 1);
  assert.equal(streamedResults[0].selectionEventId, delayedSelection.id);
  assert.equal(streamedResults[0].outcome, 'resumed');
  assert.equal((await resultsFor(payload => payload.turnId === delayed.data.turnId)).length, 1);

  await send({ harnessId: 'pi', content: '建立 Pi 原线程' });
  await switchTo('codex');
  await send({ content: '切到 Codex 后再回 Pi' });
  const piFallbackSelection = await switchTo('pi');
  const piFallback = await send({ content: 'Pi 续接失败' });
  assert.equal(piFallback.terminal.type, 'turn_completed', piFallback.terminal.payload.message);
  const [piFallbackResult] = await resultsFor(payload => payload.turnId === piFallback.turnId);
  assert.equal(piFallbackResult.payload.outcome, 'new_thread');
  assert.equal(piFallbackResult.payload.fallbackReason, 'resume_failed');
  assert.equal(piFallbackResult.payload.contextInjected, true);
  assert.equal(piFallbackResult.payload.selectionEventId, piFallbackSelection.id);
  assert.match(received.at(-1).resumeFallbackPrefix, /建立 Pi 原线程/u);
  assert.match(received.at(-1).resumeFallbackPrefix, /完成/u);

  await switchTo('codex');
  const plainResumeSelection = await switchTo('pi');
  const plainResume = await send({ content: '只续接，不注入备用上下文' });
  assert.equal(plainResume.terminal.type, 'turn_completed');
  const [plainResumeResult] = await resultsFor(payload => payload.turnId === plainResume.turnId);
  assert.equal(plainResumeResult.payload.outcome, 'resumed');
  assert.equal(plainResumeResult.payload.handoffMode, 'resume');
  assert.equal(plainResumeResult.payload.contextInjected, false);
  assert.equal(plainResumeResult.payload.selectionEventId, plainResumeSelection.id);
  assert.equal(received.at(-1).externalSessionId, 'pi-fallback-thread');
  assert.equal(received.at(-1).handoffPrefix, '');
  assert.equal(received.at(-1).resumeFallbackPrefix, '');
  const deferred = await send({ content: '原线程缺失' });
  assert.equal(deferred.terminal.type, 'turn_completed', deferred.terminal.payload.message);
  assert.match(received.at(-1).resumeFallbackPrefix, /Pi 续接失败/u);
  assert.match(received.at(-1).resumeFallbackPrefix, /只续接，不注入备用上下文/u);
});

test('内置线程从外部历史重建时，送达结果标记为已带入上下文', { timeout: 10_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-native-handoff-result-'));
  const store = new Store(home);
  const events = [];
  let handoffPrefix = '';
  const session = store.createSession({
    workspaceId: PERSONAL_WORKSPACE_ID,
    harnessId: 'codex',
    title: '内置线程交接结果',
  });
  store.append(session.id, 'user', 'user_message', {
    turnId: 'external-turn', content: '外部线程留下的目标',
  });
  store.append(session.id, 'assistant', 'assistant_message', {
    turnId: 'external-turn', content: '外部线程留下的结果',
  });
  store.append(session.id, 'system', 'turn_started', {
    sessionId: session.id, turnId: 'external-turn', harnessId: 'codex',
  });
  const native = {
    id: NATIVE_HARNESS,
    name: 'CreaOne 内置',
    capabilities: {},
    loop: { isActive: () => false, close: async () => {} },
    select: () => ({
      id: 'native-model',
      provider: {
        id: 'native-provider', name: '本地模型', apiType: 'openai-compatible',
        baseUrl: 'http://127.0.0.1/v1', models: ['native-model'],
      },
    }),
    async run(request, callbacks, options) {
      const prefix = await options?.beforeTurn?.();
      handoffPrefix = prefix ?? '';
      options?.onAccept?.({
        turnId: request.turnId,
        content: request.input.content,
        attachedFiles: [],
        attachments: [],
      });
      store.append(session.id, 'user', 'user_message', {
        turnId: request.turnId, content: request.input.content,
      });
      callbacks.delivered?.();
      callbacks.bind?.(session.id);
    },
  };
  const router = new SessionRouter({
    store,
    native,
    registry: {
      get: () => native,
      modelContextWindow: () => undefined,
      close: async () => {},
    },
    checkpoints: {},
    snapshots: { home },
    gate: {},
    publish: (type, payload) => events.push({ type, payload }),
    titles: { schedule() {}, prime() {}, waitIdle: async () => {} },
  });
  t.after(async () => {
    await router.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });

  router.switchHarness(session.id, {
    harnessId: NATIVE_HARNESS,
    modelId: 'native-model',
    providerId: 'native-provider',
    modelSource: 'native',
  });
  const started = router.start(session.id, { content: '在内置线程继续' });
  await started.ready;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (events.some(event => event.type === 'harness_handoff_result')) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const result = events.find(event => event.type === 'harness_handoff_result')?.payload;
  assert.ok(result);
  assert.equal(result.outcome, 'new_thread');
  assert.equal(result.contextInjected, true);
  assert.equal(result.handoffMode, 'full_handoff');
  assert.equal(handoffPrefix, '');
});

test('Claude Code → Codex → Claude Code 自动交接约束、改口、改动文件与验证证据', { timeout: 40_000 }, async t => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-handoff-chain-')));
  const project = join(base, 'project');
  const home = join(base, 'data');
  mkdirSync(join(project, 'src'), { recursive: true });
  const changed = join(project, 'src', 'changed.ts');
  writeFileSync(changed, 'export const before = true;\n');

  const claudeRequests = [];
  const codexRequests = [];
  const claude = {
    id: 'claude-code',
    name: 'Claude Code',
    async probe(config) { return { id: 'claude-code', defaultModel: config.defaultModel || 'fake-model' }; },
    async run(request, callbacks) {
      claudeRequests.push({
        content: request.input.content,
        externalSessionId: request.externalSessionId,
        handoffPrefix: request.handoffPrefix ?? '',
      });
      callbacks.bind(request.externalSessionId ?? 'claude-thread-1');
      callbacks.delivered?.();
      callbacks.emit('text_delta', {
        delta: request.input.content.startsWith('补充约束')
          ? '核心结论：' + '长'.repeat(12_000) + '\n待验证：Windows 实机尚未测试'
          : 'Claude Code 已完成',
      });
    },
  };
  const codex = {
    id: 'codex',
    name: 'Codex',
    async probe(config) { return { id: 'codex', defaultModel: config.defaultModel || 'fake-model' }; },
    async run(request, callbacks) {
      codexRequests.push({
        content: request.input.content,
        externalSessionId: request.externalSessionId,
        handoffPrefix: request.handoffPrefix ?? '',
      });
      callbacks.bind(request.externalSessionId ?? 'codex-thread-1');
      callbacks.delivered?.();
      if (request.input.content === 'Codex 执行测试并更新文件') {
        assert.equal(await callbacks.approve({
          callId: 'edit-1',
          toolName: 'apply_patch',
          riskLevel: 'L3',
          commandOrPath: changed,
          writePaths: [changed],
        }), true);
        writeFileSync(changed, 'export const after = true;\n');
        callbacks.emit('tool_call', {
          callId: 'test-1', toolName: 'run_shell', args: { command: 'npm test' }, riskLevel: 'L3',
        });
        callbacks.emit('tool_result', {
          callId: 'test-1', toolName: 'run_shell', ok: true,
          summary: '命令执行完成', output: { exitCode: 1, summary: 'assertion failed' }, durationMs: 12,
        });
        callbacks.emit('text_delta', {
          delta: '测试失败。\n待办：修复失败测试\n待验证：Windows 实机尚未测试',
        });
      } else {
        callbacks.emit('text_delta', { delta: 'Codex 已处理' });
      }
    },
  };

  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [claude, codex] });
  t.after(async () => {
    await runtime.close();
    rmSync(base, { recursive: true, force: true });
  });
  const { baseUrl, token } = runtime.config;
  const api = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(12_000),
  })).json();

  for (const id of ['claude-code', 'codex']) {
    assert.equal((await api('/harnesses/' + id + '/config', 'PATCH', {
      executablePath: process.execPath,
      defaultModel: 'fake-model',
    })).code, 0);
  }
  const { data: workspace } = await api('/workspaces', 'POST', {
    name: '交接链路', kind: 'coding', rootPath: project,
  });
  const { data: session } = await api('/sessions', 'POST', {
    workspaceId: workspace.id,
    permissionMode: 'full',
  });
  const sessionPath = '/sessions/' + session.id;
  const events = async () => (await api(sessionPath + '/events')).data;
  const waitTerminal = async turnId => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const terminal = (await events()).find(event => event.payload.turnId === turnId &&
        (event.type === 'turn_completed' || event.type === 'turn_error'));
      if (terminal) return terminal;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('轮次未结束');
  };
  const send = async body => {
    const accepted = await api(sessionPath + '/messages', 'POST', body);
    assert.equal(accepted.code, 0, accepted.message);
    const terminal = await waitTerminal(accepted.data.turnId);
    assert.equal(terminal.type, 'turn_completed', terminal.payload.message);
    return accepted.data.turnId;
  };
  const switchTo = async harnessId => {
    const switched = await api(sessionPath + '/harness', 'POST', { harnessId });
    assert.equal(switched.code, 0, switched.message);
    return (await events()).filter(event => event.type === 'harness_switched').at(-1);
  };

  await send({
    harnessId: 'claude-code',
    content: '优化会话交接。\n不要引入总结模型。\n不要改后端。',
  });
  await send({
    content: '补充约束：只改第 1、2 点，不推远端。\n现在可以改后端。\n决定按分层预算方案实施。',
  });

  const toCodex = await switchTo('codex');
  assert.equal(toCodex.payload.handoffMode, 'full_handoff');
  const codexTurn = await send({ content: 'Codex 执行测试并更新文件' });
  const codexRequest = codexRequests.at(-1);
  const fullPrefix = codexRequest.handoffPrefix;
  assert.match(fullPrefix, /不要引入总结模型/u);
  assert.match(fullPrefix, /不要改后端/u);
  assert.match(fullPrefix, /现在可以改后端/u);
  assert.match(fullPrefix, /只改第 1、2 点，不推远端/u);
  assert.match(fullPrefix, /决定按分层预算方案实施/u);
  assert.match(fullPrefix, /上轮助手报告（未核实）：待验证：Windows 实机尚未测试/u);
  assert.doesNotMatch(fullPrefix, /切换卡|明确选择后随下一条消息交接/u);
  const afterCodex = await events();
  const codexResult = afterCodex.find(event => event.type === 'harness_handoff_result' &&
    event.payload.turnId === codexTurn);
  assert.equal(codexResult.payload.outcome, 'new_thread');
  assert.equal(codexResult.payload.contextInjected, true);
  assert.equal(codexResult.payload.selectionEventId, toCodex.id);
  assert.ok(afterCodex.some(event => event.type === 'snapshot_created' &&
    event.payload.turnId === codexTurn &&
    event.payload.snapshot?.filePath?.replaceAll('\\', '/') === 'src/changed.ts'));

  const backToClaude = await switchTo('claude-code');
  assert.equal(backToClaude.payload.handoffMode, 'delta_handoff');
  const claudeTurn = await send({ content: '续接回 Claude' });
  const claudeRequest = claudeRequests.at(-1);
  const deltaPrefix = claudeRequest.handoffPrefix.replaceAll('\\', '/');
  assert.equal(claudeRequest.externalSessionId, 'claude-thread-1');
  assert.match(deltaPrefix, /src\/changed\.ts/u);
  assert.match(deltaPrefix, /npm test/u);
  assert.match(deltaPrefix, /失败（退出码 1）/u);
  assert.match(deltaPrefix, /assertion failed/u);
  assert.match(deltaPrefix, /上轮助手报告（未核实）：待办：修复失败测试/u);
  assert.match(deltaPrefix, /待验证：Windows 实机尚未测试/u);
  assert.doesNotMatch(deltaPrefix, /不要改后端/u);
  assert.doesNotMatch(deltaPrefix, /历史摘要/u);
  const claudeResult = (await events()).find(event => event.type === 'harness_handoff_result' &&
    event.payload.turnId === claudeTurn);
  assert.equal(claudeResult.payload.outcome, 'resumed');
  assert.equal(claudeResult.payload.contextInjected, true);
  assert.equal(claudeResult.payload.selectionEventId, backToClaude.id);
});

test('空闲时可取消 sending 交接孤儿，确认新交接 supersede 无证据孤儿', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-handoff-sending-cancel-'));
  const store = new Store(home);
  const session = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: 'sending 孤儿取消' });
  store.append(session.id, 'user', 'user_message', {
    turnId: 'history-turn', content: '需要交接的约束原文',
  });
  const sourceSeq = store.latestEventSeq(session.id);
  const insertOrphan = id => store.run(`INSERT INTO session_handoff_selections
    (id,session_id,harness_id,kind,source_seq,source_round,source_turn_id,label,preview,payload_json,
     status,turn_id,created_at,delivered_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  id, session.id, 'codex', 'excerpt', sourceSeq, 1, 'history-turn', '旧交接项', '需要交接的约束原文',
  JSON.stringify({ excerpt: '需要交接的约束原文', role: 'user' }),
  'sending', 'orphan-turn', '2026-01-01T00:00:00.000Z', null);
  insertOrphan('orphan-cancel');
  insertOrphan('orphan-confirm');
  const native = {
    id: NATIVE_HARNESS,
    name: 'CreaOne 内置',
    capabilities: {},
    loop: { isActive: () => false, close: async () => {} },
  };
  const router = new SessionRouter({
    store,
    native,
    registry: { get: () => ({ id: 'codex' }), close: async () => {} },
    checkpoints: {},
    snapshots: { home },
    gate: {},
    publish: () => {},
    titles: { schedule() {}, prime() {}, waitIdle: async () => {} },
  });
  t.after(async () => {
    await router.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });

  const cancelled = router.cancelHandoff(session.id, { harnessId: 'codex', id: 'orphan-cancel' });
  assert.equal(store.handoffSelection(session.id, 'codex', 'orphan-cancel').status, 'cancelled');
  assert.deepEqual(cancelled.pending.map(item => item.id), ['orphan-confirm']);

  const confirmed = router.confirmHandoff(session.id, {
    harnessId: 'codex', kind: 'excerpt', sourceSeq, excerpt: '需要交接的约束原文',
  });
  assert.equal(store.handoffSelection(session.id, 'codex', 'orphan-confirm').status, 'cancelled');
  assert.equal(confirmed.pending.length, 1);
  assert.equal(confirmed.pending[0].status, 'pending');
  assert.notEqual(confirmed.pending[0].id, 'orphan-confirm');
});

test('delivered 游标送达即持久化，失败不推进 completed 且下轮 delta 不重发用户原文', { timeout: 10_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-delivered-cursor-'));
  const store = new Store(home);
  const events = [];
  const requests = [];
  const hangStarted = Promise.withResolvers();
  const hangRelease = Promise.withResolvers();
  const fakeExternal = {
    id: 'codex',
    name: 'Codex',
    kind: 'cli',
    capabilities: { canBeMaster: false },
    async run(request, callbacks) {
      requests.push({
        content: request.input.content,
        externalSessionId: request.externalSessionId,
        handoffPrefix: request.handoffPrefix ?? '',
      });
      callbacks.bind(request.externalSessionId ?? 'codex-thread');
      callbacks.delivered?.();
      if (request.input.content === '送达后崩溃原文') {
        hangStarted.resolve();
        await hangRelease.promise;
        throw new Error('送达后失败');
      }
      callbacks.emit('text_delta', { delta: '已完成' });
    },
  };
  const router = new SessionRouter({
    store,
    native: {
      id: NATIVE_HARNESS, name: '内置', capabilities: {},
      loop: { isActive: () => false, close: async () => {} },
    },
    registry: {
      get: id => (id === 'codex' ? fakeExternal : undefined),
      resolveExecutable: () => process.execPath,
      resolveExecutableAsync: async () => process.execPath,
      modelContextWindow: () => undefined,
      rememberContextWindow: () => {},
      close: async () => {},
    },
    checkpoints: { hasRepo: async () => false, create: async () => undefined },
    snapshots: { home, watchExternal: () => ({ finish: async () => [] }) },
    gate: { rejectAll: () => {} },
    publish: (type, payload) => events.push({ type, payload }),
    titles: { schedule() {}, prime() {}, waitIdle: async () => {} },
  });
  t.after(async () => {
    hangRelease.resolve();
    await router.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const session = store.createSession({
    workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'codex', title: '双游标',
  });
  const waitTerminal = async turnId => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const terminal = events.find(event => event.payload.turnId === turnId &&
        (event.type === 'turn_completed' || event.type === 'turn_error'));
      if (terminal) return terminal;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('轮次未结束');
  };

  const first = router.start(session.id, { harnessId: 'codex', content: '送达后崩溃原文' });
  await first.ready;
  await hangStarted.promise;
  // 轮末 commit 尚未发生（模拟送达后崩溃）：binding 已含外部线程与 delivered 游标，completed 未推进。
  const userSeq = store.conversationEvents(session.id)
    .find(event => event.type === 'user_message' && event.payload.turnId === first.turnId).seq;
  const deliveredBinding = store.harnessBinding(session.id, 'codex');
  assert.equal(deliveredBinding.externalSessionId, 'codex-thread');
  assert.ok(deliveredBinding.deliveredThroughSeq >= userSeq);
  assert.equal(deliveredBinding.lastSyncedSeq, 0);

  hangRelease.resolve();
  assert.equal((await waitTerminal(first.turnId)).type, 'turn_error');
  const failedBinding = store.harnessBinding(session.id, 'codex');
  assert.equal(failedBinding.lastSyncedSeq, 0);
  assert.equal(failedBinding.deliveredThroughSeq, deliveredBinding.deliveredThroughSeq);

  const second = router.start(session.id, { harnessId: 'codex', content: '继续核对' });
  await second.ready;
  assert.equal((await waitTerminal(second.turnId)).type, 'turn_completed');
  assert.equal(requests.at(-1).externalSessionId, 'codex-thread');
  assert.match(requests.at(-1).handoffPrefix, /上轮异常/u);
  assert.doesNotMatch(requests.at(-1).handoffPrefix, /送达后崩溃原文/u);
  const completedBinding = store.harnessBinding(session.id, 'codex');
  assert.ok(completedBinding.lastSyncedSeq >= completedBinding.deliveredThroughSeq);
  assert.ok(completedBinding.deliveredThroughSeq > deliveredBinding.deliveredThroughSeq);
});

test('续接回退后未绑定新 ID 时终态不把失效旧 ID 绑回、不推进游标', { timeout: 10_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-resume-fallback-binding-'));
  const store = new Store(home);
  const events = [];
  const fakeExternal = {
    id: 'claude-code',
    name: 'Claude Code',
    kind: 'cli',
    resumeFallbackHandoff: true,
    capabilities: { canBeMaster: false },
    async run(request, callbacks) {
      if (request.input.content === '回退不绑定') {
        // 原会话失效回退后已送达，但引擎始终没给出新会话 ID。
        callbacks.resumeFallback?.();
        callbacks.delivered?.();
        callbacks.emit('text_delta', { delta: '已完成' });
        return;
      }
      callbacks.bind(request.externalSessionId ?? 'stale-thread');
      callbacks.delivered?.();
      callbacks.emit('text_delta', { delta: '已完成' });
    },
  };
  const router = new SessionRouter({
    store,
    native: {
      id: NATIVE_HARNESS, name: '内置', capabilities: {},
      loop: { isActive: () => false, close: async () => {} },
    },
    registry: {
      get: id => (id === 'claude-code' ? fakeExternal : undefined),
      resolveExecutable: () => process.execPath,
      resolveExecutableAsync: async () => process.execPath,
      modelContextWindow: () => undefined,
      rememberContextWindow: () => {},
      close: async () => {},
    },
    checkpoints: { hasRepo: async () => false, create: async () => undefined },
    snapshots: { home, watchExternal: () => ({ finish: async () => [] }) },
    gate: { rejectAll: () => {} },
    publish: (type, payload) => events.push({ type, payload }),
    titles: { schedule() {}, prime() {}, waitIdle: async () => {} },
  });
  t.after(async () => {
    await router.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const session = store.createSession({
    workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'claude-code', title: '回退绑定硬化',
  });
  const waitTerminal = async turnId => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const terminal = events.find(event => event.payload.turnId === turnId &&
        (event.type === 'turn_completed' || event.type === 'turn_error'));
      if (terminal) return terminal;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('轮次未结束');
  };

  const first = router.start(session.id, { harnessId: 'claude-code', content: '建立原线程' });
  await first.ready;
  assert.equal((await waitTerminal(first.turnId)).type, 'turn_completed');
  const before = store.harnessBinding(session.id, 'claude-code');
  assert.equal(before.externalSessionId, 'stale-thread');
  assert.ok(before.lastSyncedSeq > 0);

  const second = router.start(session.id, { harnessId: 'claude-code', content: '回退不绑定' });
  await second.ready;
  assert.equal((await waitTerminal(second.turnId)).type, 'turn_completed');
  const after = store.harnessBinding(session.id, 'claude-code');
  // 失效旧 ID 不得被终态回落重新绑定并推进 completed/delivered 游标，
  // 否则下轮会误以为历史已同步进失效线程。binding 行本身保留待下轮回退再处理。
  assert.equal(after.lastSyncedSeq, before.lastSyncedSeq);
  assert.equal(after.deliveredThroughSeq, before.deliveredThroughSeq);
});

test('内置引擎送达标记同步落盘，delivered 回调返回后立即查库已确认', { timeout: 10_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-native-handoff-sync-'));
  const store = new Store(home);
  const writer = new DatabaseWriter(home);
  const events = [];
  let statusAtDelivered;
  const session = store.createSession({
    workspaceId: PERSONAL_WORKSPACE_ID,
    harnessId: 'codex',
    title: '内置送达同步标记',
  });
  store.append(session.id, 'user', 'user_message', { turnId: 'external-turn', content: '外部历史问题' });
  store.append(session.id, 'assistant', 'assistant_message', { turnId: 'external-turn', content: '外部历史回答' });
  const native = {
    id: NATIVE_HARNESS,
    name: 'CreaOne 内置',
    capabilities: {},
    loop: { isActive: () => false, close: async () => {} },
    select: () => ({
      id: 'native-model',
      provider: {
        id: 'native-provider', name: '本地模型', apiType: 'openai-compatible',
        baseUrl: 'http://127.0.0.1/v1', models: ['native-model'],
      },
    }),
    async run(request, callbacks, options) {
      await options?.beforeTurn?.();
      options?.onAccept?.({
        turnId: request.turnId, content: request.input.content, attachedFiles: [], attachments: [],
      });
      store.append(session.id, 'user', 'user_message', {
        turnId: request.turnId, content: request.input.content,
      });
      callbacks.delivered?.();
      // 崩溃窗口断言：delivered 返回的同一同步点查库，标记必须已落盘，
      // 不能仍停留在 writer 异步队列里等进程中断后被对账回 pending 重发。
      statusAtDelivered = store.handoffSelection(session.id, NATIVE_HARNESS, 'native-selection')?.status;
      callbacks.bind?.(session.id);
    },
  };
  const router = new SessionRouter({
    store,
    writer,
    native,
    registry: {
      get: () => native,
      modelContextWindow: () => undefined,
      close: async () => {},
    },
    checkpoints: {},
    snapshots: { home },
    gate: {},
    publish: (type, payload) => events.push({ type, payload }),
    titles: { schedule() {}, prime() {}, waitIdle: async () => {} },
  });
  t.after(async () => {
    await router.close();
    await writer.close().catch(() => {});
    store.close();
    rmSync(home, { recursive: true, force: true });
  });

  router.switchHarness(session.id, {
    harnessId: NATIVE_HARNESS, modelId: 'native-model',
    providerId: 'native-provider', modelSource: 'native',
  });
  store.replacePendingHandoffSelection({
    id: 'native-selection', sessionId: session.id, harnessId: NATIVE_HARNESS,
    kind: 'excerpt', sourceSeq: 1, round: 1, sourceTurnId: 'external-turn',
    label: '交接摘录', preview: '外部历史问题',
    payload: { excerpt: '外部历史问题', role: 'user' },
    status: 'pending', createdAt: new Date().toISOString(),
  });
  const started = router.start(session.id, { content: '在内置线程继续' });
  await started.ready;
  for (let attempt = 0; attempt < 100 && statusAtDelivered === undefined; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(statusAtDelivered, 'delivered',
    '内置引擎 delivered 标记必须同步落盘，不得经 writer 异步队列');
  const delivered = store.handoffSelection(session.id, NATIVE_HARNESS, 'native-selection');
  assert.equal(delivered.status, 'delivered');
  assert.ok(delivered.deliveredAt);
  store.recoverSendingHandoffSelections(session.id);
  assert.equal(store.handoffSelection(session.id, NATIVE_HARNESS, 'native-selection').status, 'delivered',
    '崩溃对账不得把已同步确认的交接项回 pending 重发');
});

test('外部轮次未送达即失败时，交接项随终态同一事务结算，turn_error 发布瞬间不再 sending', { timeout: 10_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-external-undelivered-terminal-'));
  const store = new Store(home);
  const writer = new DatabaseWriter(home);
  const events = [];
  let session;
  let currentTurnId;
  let statusAtTerminal;
  let startedAtDispatch;
  const fakeExternal = {
    id: 'codex',
    name: 'Codex',
    kind: 'cli',
    capabilities: { canBeMaster: false },
    async probe(config) { return { id: 'codex', defaultModel: config.defaultModel || 'fake-model' }; },
    async run(_request, callbacks) {
      startedAtDispatch = store.get("SELECT seq FROM events WHERE session_id=? AND type='turn_started'", session.id);
      callbacks.bind('unsent-thread');
      throw new Error('发送前断线');
    },
  };
  const router = new SessionRouter({
    store,
    writer,
    native: {
      id: NATIVE_HARNESS, name: '内置', capabilities: {},
      loop: { isActive: () => false, close: async () => {} },
    },
    registry: {
      get: id => (id === 'codex' ? fakeExternal : undefined),
      resolveExecutable: () => process.execPath,
      resolveExecutableAsync: async () => process.execPath,
      modelContextWindow: () => undefined,
      rememberContextWindow: () => {},
      close: async () => {},
    },
    checkpoints: { hasRepo: async () => false, create: async () => undefined },
    snapshots: { home, watchExternal: () => ({ finish: async () => [] }) },
    gate: { rejectAll: () => {} },
    publish: (type, payload) => {
      events.push({ type, payload });
      if (type === 'turn_error' && payload.sessionId === session.id && payload.turnId === currentTurnId) {
        // 终态回调就是界面刷新交接卡的信号；此刻仍为 sending 会让待核对提示消失。
        statusAtTerminal = store.handoffSelection(session.id, 'codex', 'terminal-release-selection')?.status;
      }
    },
    titles: { schedule() {}, prime() {}, waitIdle: async () => {} },
  });
  t.after(async () => {
    await router.close();
    await writer.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });

  session = store.createSession({
    workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'codex', title: '终态交接原子结算',
  });
  store.append(session.id, 'user', 'user_message', {
    turnId: 'history-turn', content: '需要保留的约束',
  });
  const sourceSeq = store.latestEventSeq(session.id);
  store.replacePendingHandoffSelection({
    id: 'terminal-release-selection', sessionId: session.id, harnessId: 'codex',
    kind: 'excerpt', sourceSeq, round: 1, sourceTurnId: 'history-turn',
    label: '交接摘录', preview: '需要保留的约束',
    payload: { excerpt: '需要保留的约束', role: 'user' },
    status: 'pending', createdAt: new Date().toISOString(),
  });
  const started = router.start(session.id, { harnessId: 'codex', content: '继续处理' });
  currentTurnId = started.turnId;
  await started.ready;
  for (let attempt = 0; attempt < 200 && statusAtTerminal === undefined; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(startedAtDispatch, '实际派发前必须已有持久化开始事件');
  assert.equal(statusAtTerminal, 'paused',
    'turn_error 发布时交接项必须已原子结算为待核对，不能仍停留在 sending');
  assert.equal(store.handoffSelection(session.id, 'codex', 'terminal-release-selection')?.status, 'paused');
});

test('明确未发送回 pending 自动重注，普通断线保留待核对不自动重发', { timeout: 20_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-handoff-explicit-unsent-')));
  let runtime;
  t.after(async () => {
    if (runtime) await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });
  const excerpt = '三态区分摘录原文';
  const initial = new Store(home);
  let sessionId;
  let sourceSeq;
  try {
    sessionId = initial.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: '三态区分' }).id;
    initial.append(sessionId, 'user', 'user_message', { content: excerpt, turnId: 'old-turn' });
    sourceSeq = initial.latestEventSeq(sessionId);
    initial.append(sessionId, 'assistant', 'assistant_message', { content: '旧历史回答', turnId: 'old-turn' });
  } finally {
    initial.close();
  }
  const requests = [];
  const codex = {
    id: 'codex', name: 'Codex',
    async probe(config) { return { id: 'codex', defaultModel: config.defaultModel || 'small' }; },
    async run(request, callbacks) {
      requests.push({ content: request.input.content, handoffPrefix: request.handoffPrefix ?? '' });
      if (request.input.content === '明确未发送') {
        // 引擎协议明确确认零执行：确知未送达。
        callbacks.reportOutcome?.({ engineConfirmedZeroExecution: true });
        throw new Error('引擎确认未执行本轮');
      }
      if (request.input.content === '普通断线') {
        callbacks.bind('codex-thread');
        throw new Error('连接断开');
      }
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
  const confirmExcerpt = async () => {
    const confirmed = await api(`/sessions/${sessionId}/handoff-confirm`, 'POST',
      { harnessId: 'codex', kind: 'excerpt', sourceSeq, excerpt });
    assert.equal(confirmed.code, 0, confirmed.message);
    return confirmed.data.pending.at(-1);
  };
  const cardPending = async () =>
    (await api(`/sessions/${sessionId}/handoff-card?harnessId=codex`)).data.pending;

  // 明确未发送：回 pending，下一条自动注入一次后收敛。
  await confirmExcerpt();
  assert.equal((await sendAndWait('明确未发送')).type, 'turn_error');
  assert.match(requests.at(-1).handoffPrefix, new RegExp(excerpt, 'u'));
  assert.deepEqual((await cardPending()).map(item => item.status), ['pending'],
    '确知未送达应回 pending 自动恢复');
  assert.equal((await sendAndWait('自动重注')).type, 'turn_completed');
  assert.match(requests.at(-1).handoffPrefix, new RegExp(excerpt, 'u'));
  assert.deepEqual(await cardPending(), []);

  // 普通断线：送达未知保留 paused，下一条不注入；用户放弃后不再出现。
  const selection = await confirmExcerpt();
  assert.equal((await sendAndWait('普通断线')).type, 'turn_error');
  assert.deepEqual((await cardPending()).map(item => [item.id, item.status]),
    [[selection.id, 'paused']], '普通断线应保留待核对');
  const paused = await api(`/sessions/${sessionId}/handoff-card?harnessId=codex&view=paused`);
  assert.deepEqual(paused.data, await cardPending());
  assert.equal((await sendAndWait('断线后继续')).type, 'turn_completed');
  assert.doesNotMatch(requests.at(-1).handoffPrefix, new RegExp(excerpt, 'u'),
    '送达未知不得自动重发');
  const discarded = await api(`/sessions/${sessionId}/handoff-cancel`, 'POST',
    { harnessId: 'codex', id: selection.id });
  assert.equal(discarded.code, 0, discarded.message);
  assert.deepEqual(await cardPending(), []);
});

test('发送期间的新选择优先于未送达旧项，重启对账与轮末释放一致', t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-handoff-newer-'));
  const store = new Store(home);
  t.after(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  for (const restart of [false, true]) {
    const { id: sessionId } = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: '新选择' });
    const select = id => store.replacePendingHandoffSelection({
      id, sessionId, harnessId: 'codex', kind: 'excerpt', sourceSeq: 1, round: 1,
      label: id, preview: id, payload: { excerpt: id }, status: 'pending', createdAt: new Date().toISOString(),
    });
    const oldId = 'old-' + restart;
    const newId = 'new-' + restart;
    select(oldId);
    store.claimPendingHandoffSelections(sessionId, 'codex', [oldId], 'sending-turn');
    select(newId);
    if (restart) store.recoverSendingHandoffSelections();
    else {
      store.append(sessionId, 'system', 'turn_error', { turnId: 'sending-turn', confirmedZeroExecution: true });
      store.releaseSendingHandoffSelections(sessionId, [oldId], 'sending-turn');
    }
    assert.deepEqual(store.pendingHandoffSelections(sessionId, 'codex').map(item => item.id), [newId]);
  }
});
