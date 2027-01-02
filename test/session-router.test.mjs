import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { stream } from '../scripts/verify-smoke.mjs';
import { startRuntime } from './runtime-test-support.mjs';
import { SessionRouter } from '../src/runtime/harnesses/session-router.ts';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { handoffMaxBytes } from '../src/runtime/harnesses/handoff.ts';

test('P1-2：轮次结束后仍存在未退出写工具时延迟释放工作区写锁', async () => {
  const waiting = Promise.withResolvers();
  let orphaned = true;
  let releases = 0;
  const router = {
    native: {
      loop: {
        hasOrphanedWrites: () => orphaned,
        waitForOrphanedWrites: () => orphaned ? waiting.promise : Promise.resolve(),
      },
    },
  };
  SessionRouter.prototype.releaseWorkspaceAfterOrphanedWrites.call(router, 'session-a', () => { releases++; });
  assert.equal(releases, 0, '写工具未退出时不得释放工作区互斥');
  orphaned = false;
  waiting.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(releases, 1, '写工具确认退出后只释放一次');
});

test('发送前停止不把未送达的用量写入结束事件或会话状态', { timeout: 20000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-router-undelivered-stop-'));
  const started = Promise.withResolvers();
  const abortObserved = Promise.withResolvers();
  const finishAbort = Promise.withResolvers();
  const fake = {
    id: 'codex', name: 'Codex',
    async probe() { return { id: 'codex' }; },
    async run(request, callbacks) {
      callbacks.bind('saved');
      if (request.input.content === '先完成') {
        callbacks.delivered?.();
        callbacks.usage({ inputTokens: 80, outputTokens: 20, contextTokens: 100, contextWindow: 1_000 });
        callbacks.emit('text_delta', { delta: '已完成' });
        return;
      }
      callbacks.usage({ inputTokens: 250, outputTokens: 50, contextTokens: 300, contextWindow: 1_000 });
      started.resolve();
      await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }));
      abortObserved.resolve();
      await finishAbort.promise;
    },
  };
  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [fake] });
  t.after(async () => {
    finishAbort.resolve();
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });
  const { baseUrl, token } = runtime.config;
  const api = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
  })).json();
  await api('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath });
  const { data: session } = await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
  const path = '/sessions/' + session.id;
  const waitTerminal = async turnId => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const { data: events } = await api(path + '/events');
      const terminal = events.find(event => event.payload.turnId === turnId &&
        ['turn_completed', 'turn_error'].includes(event.type));
      if (terminal) return terminal;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('轮次未结束');
  };

  const first = await api(path + '/messages', 'POST', { harnessId: 'codex', content: '先完成' });
  assert.equal(first.code, 0, first.message);
  assert.equal((await waitTerminal(first.data.turnId)).type, 'turn_completed');
  const sessionStats = async () => (await api('/sessions')).data.find(item => item.id === session.id).stats;
  const baseline = await sessionStats();
  assert.equal(baseline.totalTokens, 100);
  assert.equal(baseline.rounds, 1);

  const stopped = await api(path + '/messages', 'POST', { harnessId: 'codex', content: '未送达后停止' });
  assert.equal(stopped.code, 0, stopped.message);
  await started.promise;
  assert.equal((await api(path + '/abort', 'POST', {})).data.aborted, true);
  await abortObserved.promise;
  const stopping = (await api(path + '/usage')).data.find(row => row.turnId === stopped.data.turnId);
  assert.equal(stopping.running, true);
  assert.equal(stopping.stopping, true);
  await new Promise(resolve => setTimeout(resolve, 80));
  const frozen = (await api(path + '/usage')).data.find(row => row.turnId === stopped.data.turnId);
  assert.equal(frozen.stopping, true);
  assert.equal(frozen.elapsedMs, stopping.elapsedMs);
  finishAbort.resolve();
  const terminal = await waitTerminal(stopped.data.turnId);
  const finished = (await api(path + '/usage')).data.find(row => row.turnId === stopped.data.turnId);
  assert.equal(finished.running, false);
  assert.equal(finished.stopping, false);
  assert.equal(finished.elapsedMs, stopping.elapsedMs);
  assert.equal(terminal.type, 'turn_completed');
  assert.equal(terminal.payload.finishReason, 'aborted');
  assert.equal(terminal.payload.stats.totalTokens, baseline.totalTokens);
  assert.equal(terminal.payload.stats.rounds, baseline.rounds);
  const current = await sessionStats();
  assert.equal(current.totalTokens, baseline.totalTokens);
  assert.equal(current.rounds, baseline.rounds);

  const { data: reloaded } = await api(path + '/events');
  const replayed = reloaded.find(event => event.payload.turnId === stopped.data.turnId &&
    event.type === 'turn_completed');
  assert.equal(replayed.payload.stats.totalTokens, baseline.totalTokens);
});

test('原生压缩后旧占用不再阻止续接，后续真实上报才进入新代次', { timeout: 30000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-router-context-epoch-'));
  const requests = [];
  const fake = {
    id: 'codex',
    name: 'Codex',
    async probe(config) {
      return {
        id: 'codex',
        name: 'Codex',
        defaultModel: config.defaultModel || 'large',
        models: [
          { id: 'large', label: 'Large', contextWindow: 8_000 },
          { id: 'tiny', label: 'Tiny', contextWindow: 1_500 },
        ],
      };
    },
    async run(request, callbacks) {
      requests.push(request);
      callbacks.bind(request.externalSessionId || 'thread-before-compact');
      callbacks.delivered?.();
      if (request.input.content === '先占用大量上下文') {
        callbacks.usage({ inputTokens: 5_400, outputTokens: 50, contextTokens: 5_450, contextWindow: 8_000 });
      }
      if (request.input.content === '原生压缩但暂不上报新用量') {
        callbacks.nativeCompacted?.({ trigger: 'auto', preTokens: 5_450 });
      }
      if (request.input.content === '压缩后报告新用量') {
        callbacks.usage({ inputTokens: 860, outputTokens: 40, contextTokens: 900, contextWindow: 1_500 });
      }
      callbacks.emit('text_delta', { delta: '已完成' });
    },
  };
  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [fake] });
  t.after(async () => {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });
  const { baseUrl, token } = runtime.config;
  const api = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  })).json();
  assert.equal((await api('/harnesses/codex/config', 'PATCH', {
    executablePath: process.execPath,
    defaultModel: 'large',
  })).code, 0);
  assert.equal((await api('/harnesses/codex/probe', 'POST', {})).code, 0);
  const { data: session } = await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
  const path = '/sessions/' + session.id;
  const runTurn = async (modelId, content) => {
    const accepted = await api(path + '/messages', 'POST', { harnessId: 'codex', modelId, content });
    assert.equal(accepted.code, 0, accepted.message);
    for (let attempt = 0; attempt < 100; attempt++) {
      const { data: events } = await api(path + '/events');
      const terminal = events.find(event => event.payload.turnId === accepted.data.turnId &&
        ['turn_completed', 'turn_error'].includes(event.type));
      if (terminal) return terminal;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('轮次未结束');
  };

  assert.equal((await runTurn('large', '先占用大量上下文')).type, 'turn_completed');
  const firstStats = (await api('/sessions')).data.find(item => item.id === session.id).stats;
  assert.equal(firstStats.contextUsage.compactionEpoch, 0);
  assert.equal(firstStats.contextUsage.state, 'effective');

  assert.equal((await runTurn('large', '原生压缩但暂不上报新用量')).type, 'turn_completed');
  const compactedStats = (await api('/sessions')).data.find(item => item.id === session.id).stats;
  assert.equal(compactedStats.contextUsage.tokens, 5_450, '旧读数必须保留并标记，不能伪装成新代次的占用');
  assert.equal(compactedStats.contextUsage.compactionEpoch, 0);
  assert.equal(compactedStats.contextUsage.state, 'stale');

  assert.equal((await runTurn('tiny', '压缩后报告新用量')).type, 'turn_completed');
  assert.equal(requests.at(-1).externalSessionId, 'thread-before-compact',
    '统计过期时仍应优先续接原生线程，不能据此新开会话');
  const reportedStats = (await api('/sessions')).data.find(item => item.id === session.id).stats;
  assert.equal(reportedStats.contextUsage.tokens, 900);
  assert.equal(reportedStats.contextUsage.compactionEpoch, 1);
  assert.equal(reportedStats.contextUsage.state, 'effective');
});

test('发送前断线不推进交接游标，送达确认后失败也保留绑定且不重复补发', { timeout: 30000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-router-resume-'));
  const seen = [];
  const started = Promise.withResolvers();
  const fake = {
    id: 'codex', name: 'Codex',
    async probe() { return { id: 'codex' }; },
    async run(request, callbacks) {
      seen.push({ content: request.input.content, externalId: request.externalSessionId, prefix: request.handoffPrefix });
      if (request.input.content === '失败') {
        callbacks.bind('saved');
        throw new Error('测试轮次失败');
      }
      if (request.input.content === '中止') {
        callbacks.bind('aborted');
        const stopped = Promise.withResolvers();
        request.signal.addEventListener('abort', stopped.resolve, { once: true });
        started.resolve();
        await stopped.promise;
        return;
      }
      if (request.input.content === '送达后失败') {
        callbacks.bind('saved');
        callbacks.delivered?.();
        callbacks.emit('text_delta', { delta: '已收到但未完成' });
        throw new Error('送达后测试失败');
      }
      callbacks.bind('saved');
      callbacks.delivered?.();
      callbacks.emit('text_delta', { delta: '已完成' });
    },
  };
  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [fake] });
  t.after(async () => { await runtime.close(); rmSync(home, { recursive: true, force: true }); });
  const { baseUrl, token } = runtime.config;
  const request = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
  })).json();
  await request('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath });
  const { data: session } = await request('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
  const path = '/sessions/' + session.id;
  for (const content of ['失败', '中止', '续接', '送达后失败', '最后续接']) {
    const { data } = await request(path + '/messages', 'POST', { content, harnessId: 'codex' });
    if (content === '中止') {
      await started.promise;
      assert.equal((await request(path + '/abort', 'POST', {})).data.aborted, true);
    }
    for (;;) {
      const { data: events } = await request(path + '/events');
      if (events.some(event => event.payload.turnId === data.turnId && ['turn_completed', 'turn_error'].includes(event.type))) break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  assert.deepEqual(seen.map(item => ({ content: item.content, externalId: item.externalId })), [
    { content: '失败', externalId: undefined },
    { content: '中止', externalId: undefined },
    { content: '续接', externalId: undefined },
    { content: '送达后失败', externalId: 'saved' },
    { content: '最后续接', externalId: 'saved' },
  ]);
  assert.equal(seen[0].prefix, undefined);
  assert.match(seen[1].prefix, /失败/u);
  assert.match(seen[2].prefix, /失败[\s\S]*中止/u);
  assert.equal(seen[3].prefix, undefined);
  assert.match(seen[4].prefix, /上轮异常/u);
  assert.doesNotMatch(seen[4].prefix, /送达后失败/u);
});

test('HTTP 切换引擎持久化会话字段和时间线，校验请求和不存在资源', async () => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-router-'));
  let runtime;
  try {
    runtime = await startRuntime({ host: createKeychain(), home });
    const { baseUrl, token } = runtime.config;
    const request = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
      method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
    })).json();
    const { data: session } = await request('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
    assert.equal(session.activeHarness, 'creaone-native');
    assert.equal(session.activeModel, '');
    const path = '/sessions/' + session.id;
    const switched = await request(path + '/harness', 'POST', { harnessId: 'codex', modelId: 'fake-codex' });
    assert.equal(switched.data.switched, true);
    assert.equal(switched.data.session.activeModel, 'fake-codex');
    const { data: events } = await request(path + '/events');
    assert.deepEqual(events.map(event => [event.role, event.type, event.payload.handoffMode]), [
      ['system', 'harness_switched', 'none'],
    ]);
    assert.equal((await request(path + '/messages', 'POST', { content: '测试', harnessId: 'missing' })).code, 40401);
    assert.equal((await request(path + '/harness', 'POST', { harnessId: 42 })).code, 40001);
    assert.equal((await request('/harnesses/missing/probe', 'POST', {})).code, 40401);
    assert.deepEqual((await request(path + '/checkpoints')).data, []);
    assert.equal((await request(path + '/checkpoints/missing/revert', 'POST', {})).code, 40401);
  } finally {
    await runtime?.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('创建会话即保存默认 Agent，首条消息沿用且重启后仍保持', { timeout: 20000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-router-default-harness-'));
  const received = [];
  const fake = {
    id: 'codex', name: 'Codex',
    async probe(config) { return { id: 'codex', defaultModel: config.defaultModel || 'fake-codex' }; },
    async run(request, callbacks) {
      callbacks.bind('default-agent-thread');
      callbacks.delivered?.();
      received.push(request.input.content);
      callbacks.emit('text_delta', { delta: '首条消息已收到' });
    },
  };
  let runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [fake] });
  t.after(async () => { await runtime?.close(); rmSync(home, { recursive: true, force: true }); });
  const api = async (path, method = 'GET', body) => {
    const { baseUrl, token } = runtime.config;
    return (await fetch(baseUrl + path, {
      method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
    })).json();
  };
  await api('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath });
  await api('/app/agent/config', 'PATCH', { defaultHarnessId: 'codex' });
  const created = await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'codex' });
  assert.equal(created.data.activeHarness, 'codex');
  const path = '/sessions/' + created.data.id;
  const accepted = await api(path + '/messages', 'POST', { content: '点新建后的第一条消息' });
  assert.equal(accepted.data.accepted, true);
  for (let attempt = 0; attempt < 100; attempt++) {
    const events = await api(path + '/events');
    if (events.data.some(event => event.type === 'turn_completed')) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.deepEqual(received, ['点新建后的第一条消息']);

  await runtime.close();
  runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [fake] });
  const sessions = await api('/sessions', 'GET');
  assert.equal(sessions.data.find(session => session.id === created.data.id)?.activeHarness, 'codex');
});

test('按目标模型窗口裁剪全量交接，并返回各引擎可续接或首次交接模式', { timeout: 30000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-router-budget-'));
  const requests = [];
  const fake = id => ({
    id, name: id,
    async probe(config) {
      return {
        id, name: id, defaultModel: config.defaultModel || 'small',
        models: [{ id: 'small', label: 'Small', contextWindow: id === 'codex' ? 6_000 : 200_000 }],
      };
    },
    async run(request, callbacks) {
      requests.push({
        id, content: request.input.content, prefix: request.handoffPrefix, systemAppend: request.systemAppend,
      });
      callbacks.bind(id + '-thread');
      callbacks.delivered?.();
      callbacks.emit('text_delta', { delta: '已完成' });
    },
  });
  const runtime = await startRuntime({
    host: createKeychain(), home, externalHarnesses: [fake('claude-code'), fake('codex')],
  });
  t.after(async () => { await runtime.close(); rmSync(home, { recursive: true, force: true }); });
  const { baseUrl, token } = runtime.config;
  const request = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
  })).json();
  for (const id of ['claude-code', 'codex']) {
    assert.equal((await request('/harnesses/' + id + '/config', 'PATCH', {
      executablePath: process.execPath, defaultModel: 'small',
    })).code, 0);
  }
  const { data: session } = await request('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
  const path = '/sessions/' + session.id;
  const before = await request(path + '/handoff-options');
  assert.ok(before.data.every(option => option.mode === 'none'));
  const runTurn = async (harnessId, content) => {
    const accepted = await request(path + '/messages', 'POST', { harnessId, content, modelId: 'small' });
    assert.equal(accepted.code, 0, accepted.message);
    for (let attempt = 0; attempt < 100; attempt++) {
      const { data: events } = await request(path + '/events');
      if (events.some(event => event.payload.turnId === accepted.data.turnId &&
          ['turn_completed', 'turn_error'].includes(event.type))) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('轮次未结束');
  };
  await runTurn('claude-code', '历史讨论：' + '长内容'.repeat(6_000));
  const afterHistory = await request(path + '/handoff-options');
  const modes = Object.fromEntries(afterHistory.data.map(option => [option.harnessId, option.mode]));
  assert.equal(modes['claude-code'], 'resume');
  assert.equal(modes.codex, 'full_handoff');

  const current = '本轮必须完整保留的指令';
  await runTurn('codex', current);
  const handoff = requests.at(-1);
  assert.equal(handoff.content, current);
  const budget = handoffMaxBytes({
    contextWindow: 6_000, systemText: handoff.systemAppend, currentInput: current,
  });
  assert.ok(budget > 0 && budget < 40_000);
  assert.ok(Buffer.byteLength(handoff.prefix) <= budget);
  assert.match(handoff.prefix, /历史讨论/u);
});

test('旧引擎线程上下文已满时改用新线程接管；新旧线程都放不下则保留游标并拒绝发送', { timeout: 30000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-router-p1-'));
  const requests = [];
  const fake = id => ({
    id, name: id,
    async probe(config) {
      return {
        id, name: id, defaultModel: config.defaultModel || 'small',
        models: [
          { id: 'small', label: 'Small', contextWindow: id === 'codex' ? 6_000 : 200_000 },
          { id: 'tiny', label: 'Tiny', contextWindow: 1_500 },
        ],
      };
    },
    async run(request, callbacks) {
      requests.push({
        id, content: request.input.content, modelId: request.modelId,
        externalId: request.externalSessionId, prefix: request.handoffPrefix,
      });
      const nextId = id === 'codex'
        ? (request.externalSessionId ?? (request.modelId === 'small' ? 'codex-new' : 'codex-tiny'))
        : 'claude-thread';
      callbacks.bind(nextId);
      callbacks.delivered?.();
      if (id === 'codex' && request.input.content === '先讨论方案') {
        callbacks.usage({
          inputTokens: 5_400, outputTokens: 50, contextTokens: 5_450, contextWindow: 6_000,
        });
      }
      callbacks.emit('text_delta', { delta: '已完成' });
    },
  });
  const runtime = await startRuntime({
    host: createKeychain(), home, externalHarnesses: [fake('claude-code'), fake('codex')],
  });
  t.after(async () => { await runtime.close(); rmSync(home, { recursive: true, force: true }); });
  const { baseUrl, token } = runtime.config;
  const request = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
  })).json();
  for (const id of ['claude-code', 'codex']) {
    assert.equal((await request('/harnesses/' + id + '/config', 'PATCH', {
      executablePath: process.execPath, defaultModel: 'small',
    })).code, 0);
    assert.equal((await request('/harnesses/' + id + '/probe', 'POST', {})).code, 0);
  }
  const { data: session } = await request('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
  const path = '/sessions/' + session.id;
  const runTurn = async (harnessId, modelId, content) => {
    const accepted = await request(path + '/messages', 'POST', { harnessId, modelId, content });
    assert.equal(accepted.code, 0, accepted.message);
    for (let attempt = 0; attempt < 100; attempt++) {
      const { data: events } = await request(path + '/events');
      if (events.some(event => event.payload.turnId === accepted.data.turnId &&
          ['turn_completed', 'turn_error'].includes(event.type))) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('轮次未结束');
  };

  await runTurn('codex', 'small', '先讨论方案');
  await runTurn('claude-code', 'small', '必须使用 Java 8');
  const rejected = await request(path + '/messages', 'POST', {
    harnessId: 'codex', modelId: 'tiny', content: '继续',
  });
  assert.equal(rejected.code, 40901);
  assert.match(rejected.message, /上下文不足以交接历史/u);
  assert.equal(requests.filter(item => item.id === 'codex').length, 1);

  await runTurn('codex', 'small', '继续');
  const fallback = requests.at(-1);
  assert.equal(fallback.id, 'codex');
  assert.equal(fallback.externalId, undefined);
  assert.match(fallback.prefix, /先讨论方案/u);
  assert.match(fallback.prefix, /必须使用 Java 8/u);
  const events = (await request(path + '/events')).data;
  const switchEvents = events.filter(event => event.type === 'harness_switched');
  assert.equal(switchEvents.at(-1).payload.handoffMode, 'full_handoff');
  const notice = events.filter(event => event.type === 'harness_resume_fallback').at(-1);
  assert.equal(notice.payload.reason, 'context_window');
  assert.match(notice.payload.message, /新开线程并发送精简交接上下文/u);

  await runTurn('codex', 'small', '最后确认');
  const resumed = requests.at(-1);
  assert.equal(resumed.externalId, 'codex-new');
  assert.equal(resumed.prefix, undefined);
});

test('同引擎换小窗口模型时，放得下继续原生会话，放不下则重建或拒绝', { timeout: 30000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-router-model-window-'));
  const requests = [];
  let assignedSessions = 0;
  const fake = {
    id: 'codex',
    name: 'Codex',
    async probe(config) {
      return {
        id: 'codex',
        name: 'Codex',
        defaultModel: config.defaultModel || 'large',
        models: [
          { id: 'large', label: 'Large', contextWindow: 8_000 },
          { id: 'small', label: 'Small', contextWindow: 4_000 },
          { id: 'tiny', label: 'Tiny', contextWindow: 1_500 },
        ],
      };
    },
    async run(request, callbacks) {
      const assigned = request.externalSessionId || 'codex-native-' + (++assignedSessions);
      requests.push({
        content: request.input.content,
        modelId: request.modelId,
        externalId: request.externalSessionId,
        assigned,
        prefix: request.handoffPrefix,
      });
      callbacks.bind(assigned);
      if (request.input.content === '首次断线') {
        callbacks.usage({ inputTokens: 260, outputTokens: 40, contextTokens: 300, contextWindow: 4_000 });
        throw new Error('新线程收到消息前断开');
      }
      callbacks.delivered?.();
      if (request.input.content === '轻量任务') {
        callbacks.usage({ inputTokens: 900, outputTokens: 100, contextTokens: 1_000, contextWindow: 8_000 });
      }
      if (request.input.content === '先讨论方案') {
        callbacks.usage({ inputTokens: 5_400, outputTokens: 50, contextTokens: 5_450, contextWindow: 8_000 });
      }
      callbacks.emit('text_delta', { delta: '已完成' });
    },
  };
  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [fake] });
  t.after(async () => { await runtime.close(); rmSync(home, { recursive: true, force: true }); });
  const { baseUrl, token } = runtime.config;
  const request = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
  })).json();
  assert.equal((await request('/harnesses/codex/config', 'PATCH', {
    executablePath: process.execPath,
    defaultModel: 'large',
  })).code, 0);
  assert.equal((await request('/harnesses/codex/probe', 'POST', {})).code, 0);
  const createSession = async () => (await request('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID })).data;
  const runTurn = async (path, modelId, content) => {
    const accepted = await request(path + '/messages', 'POST', { harnessId: 'codex', modelId, content });
    assert.equal(accepted.code, 0, accepted.message);
    for (let attempt = 0; attempt < 100; attempt++) {
      const { data: events } = await request(path + '/events');
      if (events.some(event => event.payload.turnId === accepted.data.turnId &&
          ['turn_completed', 'turn_error'].includes(event.type))) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('轮次未结束');
  };

  const lightweight = await createSession();
  const lightweightPath = '/sessions/' + lightweight.id;
  await runTurn(lightweightPath, 'large', '轻量任务');
  await runTurn(lightweightPath, 'small', '继续轻量任务');
  assert.equal(requests[1].externalId, requests[0].assigned);
  assert.equal(requests[1].prefix, undefined);

  const crowded = await createSession();
  const crowdedPath = '/sessions/' + crowded.id;
  await runTurn(crowdedPath, 'large', '先讨论方案');
  const beforeReject = requests.length;
  const rejected = await request(crowdedPath + '/messages', 'POST', {
    harnessId: 'codex',
    modelId: 'tiny',
    content: '继续',
  });
  assert.equal(rejected.code, 40901);
  assert.match(rejected.message, /上下文不足以交接历史/u);
  assert.equal(requests.length, beforeReject);

  await runTurn(crowdedPath, 'small', '首次断线');
  const disconnectedAttempt = requests.at(-1);
  assert.equal(disconnectedAttempt.externalId, undefined);
  assert.match(disconnectedAttempt.prefix, /先讨论方案/u);
  const afterDisconnect = (await request('/sessions')).data.find(item => item.id === crowded.id);
  assert.equal(afterDisconnect.activeModel, 'small');
  assert.equal(afterDisconnect.stats.windowModelId, 'large');
  assert.equal(afterDisconnect.stats.contextWindow, 8_000);
  assert.equal(afterDisconnect.stats.lastContextTokens, 5_450);

  await runTurn(crowdedPath, 'small', '继续');
  const rebuilt = requests.at(-1);
  assert.equal(rebuilt.modelId, 'small');
  assert.equal(rebuilt.externalId, undefined);
  assert.notEqual(rebuilt.assigned, disconnectedAttempt.assigned);
  assert.match(rebuilt.prefix, /先讨论方案/u);
  const notice = (await request(crowdedPath + '/events')).data
    .filter(event => event.type === 'harness_resume_fallback').at(-1);
  assert.equal(notice.payload.reason, 'context_window');
  assert.match(notice.payload.message, /目标模型无法容纳原线程上下文/u);

  await runTurn(crowdedPath, 'small', '确认');
  const resumed = requests.at(-1);
  assert.equal(resumed.externalId, rebuilt.assigned);
  assert.equal(resumed.prefix, undefined);
});

test('外部轮次走共享审批、同会话增量交接与中止', { timeout: 30000 }, async () => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-router-turn-')));
  const root = join(home, 'workspace');
  mkdirSync(root);
  const file = join(root, 'note.txt');
  writeFileSync(file, '原文');
  const requests = [];
  const fake = id => ({
    id, name: id,
    async probe(config) { return { id, defaultModel: config.defaultModel }; },
    async run(request, callbacks) {
      requests.push({ id, externalSessionId: request.externalSessionId, handoffPrefix: request.handoffPrefix,
        systemAppend: request.systemAppend, content: request.input.content });
      callbacks.bind(id + '-thread');
      callbacks.delivered?.();
      if (id === 'claude-code') {
        const approved = await callbacks.approve({ callId: 'tool-1', toolName: 'run_shell', riskLevel: 'L3', commandOrPath: 'echo ok' });
        assert.equal(approved, true);
      } else {
        const approved = await callbacks.approve({
          callId: 'edit-1', toolName: 'apply_patch', riskLevel: 'L3', commandOrPath: file, writePaths: [file],
        });
        assert.equal(approved, true);
        writeFileSync(file, '编码引擎更新');
      }
      if (request.input.content.includes('运行时报错')) throw new Error('模拟运行时异常');
      callbacks.emit('text_delta', { delta: id + ' 的答复' });
    },
  });
  let runtime;
  try {
    runtime = await startRuntime({ host: createKeychain(), home: join(home, 'data'), externalHarnesses: [fake('claude-code'), fake('codex')] });
    const activityChanges = [];
    runtime.subscribeActivity(change => activityChanges.push(change));
    const { baseUrl, token } = runtime.config;
    const raw = (path, method = 'GET', body) => fetch(baseUrl + path, {
      method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
    });
    const api = async (...args) => (await raw(...args)).json();
    for (const id of ['claude-code', 'codex']) {
      assert.equal((await api('/harnesses/' + id + '/config', 'PATCH', { executablePath: process.execPath, defaultModel: 'fake' })).code, 0);
    }
    const { data: workspace } = await api('/workspaces', 'POST', { name: '非 Git 项目', kind: 'coding', rootPath: root });
    const { data: memory } = await api('/memories', 'POST', { scope: 'project', workspaceId: workspace.id,
      title: '项目规则', content: '文'.repeat(2500) + '保留旧数据' });
    const { data: session } = await api('/sessions', 'POST', { workspaceId: workspace.id });
    const path = '/sessions/' + session.id;
    const turn = async (id, content, abort = false, expectError = false) => {
      const response = await raw(path + '/stream');
      const { data } = await api(path + '/messages', 'POST', { harnessId: id, content });
      assert.equal(data.accepted, true);
      for await (const frame of stream(response)) {
        if (frame.data.turnId !== data.turnId) continue;
        if (frame.type === 'turn_started') assert.equal(frame.data.harnessId, id);
        if (frame.type === 'approval_required') {
          assert.ok(runtime.pendingApprovalIds().includes(frame.data.approvalId));
          assert.ok(runtime.pendingApprovalTargets().some(item =>
            item.approvalId === frame.data.approvalId && item.sessionId === session.id));
          assert.equal((await api(path + '/harness', 'POST', { harnessId: 'codex' })).code, 40301);
          if (abort) assert.equal((await api(path + '/abort', 'POST', {})).data.aborted, true);
          else assert.equal((await api('/approvals/' + frame.data.approvalId + '/resolve', 'POST', { decision: 'allow_once' })).code, 0);
        }
        if (frame.type === 'turn_error') {
          if (expectError) return 'error:' + frame.data.message;
          assert.fail(frame.data.message);
        }
        if (frame.type === 'turn_completed') return frame.data.finishReason;
      }
      assert.fail('缺少轮次结束事件');
    };
    assert.equal(await turn('claude-code', '第一问'), 'stop');
    assert.equal(runtime.pendingApprovalIds().length, 0);
    assert.ok(activityChanges.some(change => change.approvalsChanged));
    const longPrompt = '第二问' + '验'.repeat(15_000) + '本轮要求的结尾';
    assert.equal(await turn('codex', longPrompt), 'stop');
    assert.match(requests[0].systemAppend, /保留旧数据/u);
    assert.match(requests[1].systemAppend, /保留旧数据/u);
    assert.equal(requests[1].content, longPrompt);
    assert.equal((await api('/memories/' + memory.id, 'DELETE')).code, 0);
    const { data: snapshots } = await api(path + '/snapshots');
    assert.equal(snapshots.length, 1);
    assert.equal(snapshots[0].filePath, 'note.txt');
    assert.equal(readFileSync(file, 'utf8'), '编码引擎更新');
    assert.equal((await api(path + '/turns/' + snapshots[0].turnId + '/revert', 'POST', {})).data.reverted, true);
    assert.equal(readFileSync(file, 'utf8'), '原文');
    assert.equal(await turn('claude-code', '第三问', true), 'aborted');
    assert.equal(requests[0].handoffPrefix, undefined);
    assert.match(requests[1].handoffPrefix, /第一问/u);
    assert.equal(requests[2].externalSessionId, 'claude-code-thread');
    assert.doesNotMatch(requests[2].systemAppend ?? '', /保留旧数据/u);
    assert.match(requests[2].handoffPrefix, /第二问/u);
    assert.doesNotMatch(requests[2].handoffPrefix, /第一问/u);
    assert.equal(await turn('claude-code', '中止后的核对'), 'stop');
    assert.equal(requests[3].externalSessionId, 'claude-code-thread');
    assert.match(requests[3].handoffPrefix, /上轮已中止/u);
    assert.doesNotMatch(requests[3].handoffPrefix, /第三问/u);
    assert.match(await turn('claude-code', '运行时报错', false, true), /^error:运行时或模型请求失败/u);
    assert.equal(await turn('claude-code', '异常后的核对'), 'stop');
    assert.equal(requests[5].externalSessionId, 'claude-code-thread');
    assert.match(requests[5].handoffPrefix, /上轮异常/u);
    assert.doesNotMatch(requests[5].handoffPrefix, /运行时报错/u);
    // 这两个引擎都不支持注入 MCP、拿不到历史回查工具：提示只说明历史有省略，不出现工具名。
    assert.match(requests[2].handoffPrefix, /历史有省略：更早的对话未包含在本次交接中。/u);
    assert.doesNotMatch(requests[2].handoffPrefix, /read_session_history/u);
    const { data: events } = await api(path + '/events');
    assert.deepEqual(events.filter(event => event.type === 'harness_switched').map(event => event.payload.handoffMode),
      ['none', 'full_handoff', 'delta_handoff']);
  } finally {
    await runtime?.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('普通快照单文件和整轮回滚都遵守同会话及同目录写锁', { timeout: 30000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-router-snapshot-lock-')));
  const root = join(home, 'workspace');
  mkdirSync(root);
  const file = join(root, 'note.txt');
  writeFileSync(file, '原文');
  const originalMode = statSync(file).mode & 0o777;
  const holding = new Map();
  const fake = {
    id: 'codex', name: 'Codex',
    async probe() { return { id: 'codex' }; },
    async run(request, callbacks) {
      callbacks.bind('thread');
      callbacks.delivered?.();
      if (request.input.content === '写入快照') {
        assert.equal(await callbacks.approve({
          callId: 'write-note', toolName: 'apply_patch', riskLevel: 'L1', commandOrPath: file, writePaths: [file],
        }), true);
        writeFileSync(file, 'Agent 修改');
        callbacks.emit('text_delta', { delta: '已修改' });
        return;
      }
      holding.get(request.input.content)?.resolve();
      await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }));
    },
  };
  const runtime = await startRuntime({ host: createKeychain(), home: join(home, 'data'), externalHarnesses: [fake] });
  t.after(async () => { await runtime.close(); rmSync(home, { recursive: true, force: true }); });
  const { baseUrl, token } = runtime.config;
  const api = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
  })).json();
  await api('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath, defaultModel: 'fake' });
  const { data: workspace } = await api('/workspaces', 'POST', { name: '快照锁项目', kind: 'coding', rootPath: root });
  const { data: first } = await api('/sessions', 'POST', { workspaceId: workspace.id, permissionMode: 'full' });
  const { data: second } = await api('/sessions', 'POST', { workspaceId: workspace.id, permissionMode: 'full' });
  const path = '/sessions/' + first.id;
  const waitTerminal = async (sessionId, turnId) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const { data: events } = await api('/sessions/' + sessionId + '/events');
      const terminal = events.find(event => event.payload.turnId === turnId &&
        ['turn_completed', 'turn_error'].includes(event.type));
      if (terminal) return terminal;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('轮次未结束');
  };

  const written = await api(path + '/messages', 'POST', { harnessId: 'codex', content: '写入快照' });
  assert.equal(written.code, 0, written.message);
  assert.equal((await waitTerminal(first.id, written.data.turnId)).type, 'turn_completed');
  const { data: snapshots } = await api(path + '/snapshots');
  assert.equal(snapshots.length, 1);
  assert.equal(readFileSync(file, 'utf8'), 'Agent 修改');

  const hold = async (sessionId, label) => {
    const gate = Promise.withResolvers();
    holding.set(label, gate);
    const message = await api('/sessions/' + sessionId + '/messages', 'POST', { harnessId: 'codex', content: label });
    assert.equal(message.code, 0, message.message);
    await gate.promise;
    return message.data.turnId;
  };
  // 同一会话的普通轮次占用工作区时，两条回滚入口都必须等待轮次结束。
  const sameSessionTurn = await hold(first.id, '保持运行');
  assert.equal((await api(path + '/turns/' + written.data.turnId + '/revert', 'POST', {})).code, 40301);
  assert.equal((await api('/snapshots/' + snapshots[0].id + '/revert', 'POST', {})).code, 40301);
  assert.equal(readFileSync(file, 'utf8'), 'Agent 修改');
  assert.equal((await api(path + '/abort', 'POST', {})).data.aborted, true);
  await waitTerminal(first.id, sameSessionTurn);

  // 同一项目的普通轮次串行，避免另一个会话把文件内容写进当前轮次尚未结算的快照。
  const firstTurn = await hold(first.id, '独占 A');
  const blocked = await api('/sessions/' + second.id + '/messages', 'POST', { harnessId: 'codex', content: '并行 B' });
  assert.equal(blocked.code, 40301);
  assert.match(blocked.message, /工作区已有进行中的写入/u);
  assert.equal((await api(path + '/turns/' + written.data.turnId + '/revert', 'POST', {})).code, 40301);
  assert.equal((await api('/snapshots/' + snapshots[0].id + '/revert', 'POST', {})).code, 40301);
  assert.equal(readFileSync(file, 'utf8'), 'Agent 修改');
  assert.equal((await api('/sessions/' + first.id + '/abort', 'POST', {})).data.aborted, true);
  await waitTerminal(first.id, firstTurn);

  const secondTurn = await hold(second.id, '顺序 B');
  assert.equal((await api('/snapshots/' + snapshots[0].id + '/revert', 'POST', {})).code, 40301);
  assert.equal((await api('/sessions/' + second.id + '/abort', 'POST', {})).data.aborted, true);
  await waitTerminal(second.id, secondTurn);

  if (process.platform !== 'win32') {
    chmodSync(file, 0o600);
    const permissionChanged = await api('/snapshots/' + snapshots[0].id + '/revert', 'POST', {});
    assert.equal(permissionChanged.code, 0);
    assert.equal(permissionChanged.data.reverted, false);
    assert.deepEqual(permissionChanged.data.skippedFiles, [
      { filePath: 'note.txt', reason: 'changed', detail: 'permission_changed' },
    ]);
    assert.equal(permissionChanged.data.partial, true);
    assert.equal(readFileSync(file, 'utf8'), 'Agent 修改');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const forced = await api('/snapshots/' + snapshots[0].id + '/revert', 'POST', { force: true });
    assert.equal(forced.code, 0);
    assert.equal(forced.data.reverted, false);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    chmodSync(file, originalMode);
  }

  assert.equal((await api('/snapshots/' + snapshots[0].id + '/revert', 'POST', {})).data.reverted, true);
  assert.equal(readFileSync(file, 'utf8'), '原文');

  // 个人空间没有工作区目录，导出快照仍应按实际导出目标进入锁。
  const { data: personal } = await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID, permissionMode: 'full' });
  const personalPath = '/sessions/' + personal.id;
  const exported = await api(personalPath + '/export/excel', 'POST', {
    title: '快照报告', columns: ['数量'], rows: [{ 数量: 1 }], fileName: 'report.xlsx',
  });
  assert.equal(exported.code, 0, exported.message);
  const { data: personalSnapshots } = await api(personalPath + '/snapshots');
  assert.equal(personalSnapshots.length, 1);
  const personalTurn = await hold(personal.id, '个人保持运行');
  assert.equal((await api('/snapshots/' + personalSnapshots[0].id + '/revert', 'POST', {})).code, 40301);
  assert.equal((await api(personalPath + '/abort', 'POST', {})).data.aborted, true);
  await waitTerminal(personal.id, personalTurn);
  assert.equal((await api('/snapshots/' + personalSnapshots[0].id + '/revert', 'POST', {})).data.reverted, true);
});

test('普通会话串行后，回滚 A 不会覆盖随后由 B 改写的同一文件', { timeout: 30000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-router-session-rollback-')));
  const root = join(home, 'workspace');
  mkdirSync(root);
  const file = join(root, 'note.txt');
  writeFileSync(file, '原文');
  const aStarted = Promise.withResolvers();
  const releaseA = Promise.withResolvers();
  const fake = {
    id: 'codex', name: 'Codex',
    async probe() { return { id: 'codex' }; },
    async run(request, callbacks) {
      callbacks.bind('thread');
      if (request.input.content === 'A 写入') {
        assert.equal(await callbacks.approve({
          callId: 'write-a', toolName: 'apply_patch', riskLevel: 'L1', commandOrPath: file, writePaths: [file],
        }), true);
        writeFileSync(file, 'A 版本');
        callbacks.delivered?.();
        callbacks.emit('text_delta', { delta: 'A 已完成写入' });
        aStarted.resolve();
        await releaseA.promise;
        return;
      }
      assert.equal(request.input.content, 'B 写入');
      assert.equal(await callbacks.approve({
        callId: 'write-b', toolName: 'apply_patch', riskLevel: 'L1', commandOrPath: file, writePaths: [file],
      }), true);
      writeFileSync(file, 'B 版本');
      callbacks.delivered?.();
      callbacks.emit('text_delta', { delta: 'B 已完成写入' });
    },
  };
  const runtime = await startRuntime({ host: createKeychain(), home: join(home, 'data'), externalHarnesses: [fake] });
  t.after(async () => {
    releaseA.resolve();
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });
  const { baseUrl, token } = runtime.config;
  const api = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
  })).json();
  const waitTerminal = async (sessionId, turnId) => {
    for (let attempt = 0; attempt < 150; attempt++) {
      const { data: events } = await api('/sessions/' + sessionId + '/events');
      const terminal = events.find(event => event.payload.turnId === turnId &&
        ['turn_completed', 'turn_error'].includes(event.type));
      if (terminal) return terminal;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('轮次未结束');
  };

  await api('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath, defaultModel: 'fake' });
  const { data: workspace } = await api('/workspaces', 'POST', { name: '会话串行', kind: 'coding', rootPath: root });
  const { data: first } = await api('/sessions', 'POST', { workspaceId: workspace.id, permissionMode: 'full' });
  const { data: second } = await api('/sessions', 'POST', { workspaceId: workspace.id, permissionMode: 'full' });
  const path = '/sessions/' + first.id;

  const firstMessage = await api(path + '/messages', 'POST', { harnessId: 'codex', content: 'A 写入' });
  assert.equal(firstMessage.code, 0, firstMessage.message);
  await aStarted.promise;
  const blocked = await api('/sessions/' + second.id + '/messages', 'POST', { harnessId: 'codex', content: 'B 写入' });
  assert.equal(blocked.code, 40301, 'A 仍在写入时，B 必须被工作区锁拒绝');
  assert.equal(readFileSync(file, 'utf8'), 'A 版本');

  releaseA.resolve();
  assert.equal((await waitTerminal(first.id, firstMessage.data.turnId)).type, 'turn_completed');
  const { data: snapshots } = await api(path + '/snapshots');
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].turnId, firstMessage.data.turnId);

  const secondMessage = await api('/sessions/' + second.id + '/messages', 'POST', { harnessId: 'codex', content: 'B 写入' });
  assert.equal(secondMessage.code, 0, secondMessage.message);
  assert.equal((await waitTerminal(second.id, secondMessage.data.turnId)).type, 'turn_completed');
  assert.equal(readFileSync(file, 'utf8'), 'B 版本');

  const reverted = await api(path + '/turns/' + firstMessage.data.turnId + '/revert', 'POST', {});
  assert.equal(reverted.code, 40901);
  assert.equal(readFileSync(file, 'utf8'), 'B 版本', 'A 的普通回滚不能覆盖 B 后来写入的内容');
});

test('支持注入 MCP 的外部引擎能拿到历史回查工具，交接提示里保留按序号回查的指引', { timeout: 30000 }, async () => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-router-history-tool-')));
  const root = join(home, 'workspace');
  mkdirSync(root);
  const prefixes = [];
  const harness = id => ({
    id, name: id,
    capabilities: { canBeMaster: true, canInjectMcp: true, supportsResume: true, supportsApprovals: true,
      supportsStreaming: true, supportsOfficeAndBrowser: false },
    async probe(config) { return { id, defaultModel: config.defaultModel }; },
    async run(request, callbacks) {
      prefixes.push(request.handoffPrefix);
      callbacks.bind('thread');
      callbacks.delivered?.();
      callbacks.emit('text_delta', { delta: '答复' });
    },
  });
  let runtime;
  try {
    runtime = await startRuntime({ host: createKeychain(), home: join(home, 'data'), externalHarnesses: [harness('codex'), harness('claude-code')] });
    const token = runtime.config.token;
    const api = async (path, method = 'GET', body) => (await fetch(runtime.config.baseUrl + path, {
      method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    })).json();
    const { data: workspace } = await api('/workspaces', 'POST', { name: '项目', kind: 'coding', rootPath: root });
    // 外部引擎必须显式指定可执行文件：本机是否装了同名命令行程序不应影响用例结果。
    for (const id of ['codex', 'claude-code']) {
      const result = await api('/harnesses/' + id + '/config', 'PATCH', { executablePath: process.execPath });
      assert.equal(result.code, 0, result.message);
    }
    const { data: session } = await api('/sessions', 'POST', { workspaceId: workspace.id });
    const path = '/sessions/' + session.id;
    const turn = async (harnessId, content) => {
      const response = await fetch(runtime.config.baseUrl + path + '/stream', {
        headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(15000),
      });
      const { data, message } = await api(path + '/messages', 'POST', { harnessId, content });
      assert.equal(data?.accepted, true, message);
      for await (const frame of stream(response)) {
        if (frame.data?.turnId !== data.turnId) continue;
        if (frame.type === 'turn_error') assert.fail(frame.data.message);
        if (frame.type === 'turn_completed') return;
      }
      assert.fail('缺少轮次结束事件');
    };
    await turn('codex', '第一问');
    // 另一个引擎的超长一轮在切回时的增量交接里放不下，交接提示会说明有省略并给出回查指引。
    await turn('claude-code', '第二问' + '验'.repeat(15_000));
    await turn('codex', '第三问');
    assert.match(prefixes[2], /历史有省略，可用 read_session_history 按序号回查/u);
  } finally {
    await runtime?.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('外部引擎命令按权限模式分级，工作区免除常规审批，完整访问不再拦截非红线护栏', { timeout: 30000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-router-risk-'));
  const root = join(home, 'workspace');
  mkdirSync(root);
  const approvals = [];
  const fake = {
    id: 'claude-code', name: 'Claude Code',
    async probe(config) { return { id: 'claude-code', defaultModel: config.defaultModel }; },
    async run(request, callbacks) {
      callbacks.bind('claude-risk-thread');
      callbacks.delivered?.();
      // 1. 只读管道命令应判为 L1，在 standard 与 workspace 下均自动放行
      assert.equal(await callbacks.approve({
        callId: 'c-read', toolName: 'run_shell', riskLevel: 'L3',
        commandOrPath: 'grep -rn "foo\\|bar" src --include=*.ts | head -30', allowSession: true,
      }), true);
      // 2. 常规开发命令应判为 L2，在 workspace 下自动放行，在 standard 下弹窗并支持本会话放行
      assert.equal(await callbacks.approve({
        callId: 'c-dev', toolName: 'run_shell', riskLevel: 'L3',
        commandOrPath: 'npm test', allowSession: true,
      }), true);
      // 3. 非红线护栏命令在 full 模式下同样直接放行，不再创建审批
      if (request.input.content === '护栏校验') {
        assert.equal(await callbacks.approve({
          callId: 'c-guard', toolName: 'run_shell', riskLevel: 'L3',
          commandOrPath: 'git reset --hard HEAD~1', allowSession: true,
        }), true);
      }
      callbacks.emit('text_delta', { delta: 'ok' });
    },
  };
  const runtime = await startRuntime({ host: createKeychain(), home: join(home, 'data'), externalHarnesses: [fake] });
  t.after(async () => { await runtime.close(); rmSync(home, { recursive: true, force: true }); });
  const { baseUrl, token } = runtime.config;
  const raw = (path, method = 'GET', body) => fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
  });
  const api = async (...args) => (await raw(...args)).json();
  await api('/harnesses/claude-code/config', 'PATCH', { executablePath: process.execPath });
  const { data: workspace } = await api('/workspaces', 'POST', { name: '分级测试工程', kind: 'coding', rootPath: root });
  const { data: session } = await api('/sessions', 'POST', { workspaceId: workspace.id });
  const path = '/sessions/' + session.id;
  const runTurn = async (permissionMode, content) => {
    const response = await raw(path + '/stream');
    const { data } = await api(path + '/messages', 'POST', { harnessId: 'claude-code', permissionMode, content });
    assert.equal(data.accepted, true);
    for await (const frame of stream(response)) {
      if (frame.data.turnId !== data.turnId) continue;
      if (frame.type === 'approval_required') {
        approvals.push({ mode: permissionMode, callId: frame.data.callId, riskLevel: frame.data.riskLevel, allowSession: frame.data.allowSession });
        await api('/approvals/' + frame.data.approvalId + '/resolve', 'POST', { decision: 'allow_once' });
      }
      if (frame.type === 'turn_error') assert.fail(frame.data.message);
      if (frame.type === 'turn_completed') return;
    }
  };
  await runTurn('workspace', '工作区自动测试');
  await runTurn('standard', '标准审批测试');
  await runTurn('full', '护栏校验');
  assert.deepEqual(approvals, [
    { mode: 'standard', callId: 'c-dev', riskLevel: 'L2', allowSession: true },
  ]);
});

test('外部主对话任务中切到完整访问，当前回合立即放行挂起审批和后续请求', { timeout: 20000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-router-live-permission-'));
  const root = join(home, 'workspace');
  mkdirSync(root);
  const approvals = [];
  const fake = {
    id: 'codex', name: 'Codex',
    async probe(config) { return { id: 'codex', defaultModel: config.defaultModel }; },
    async run(_request, callbacks) {
      callbacks.bind('live-permission-thread');
      callbacks.delivered?.();
      approvals.push(await callbacks.approve({
        callId: 'before-switch', toolName: 'run_shell', riskLevel: 'L3',
        commandOrPath: 'git reset --hard HEAD~1', allowSession: true,
      }));
      approvals.push(await callbacks.approve({
        callId: 'after-switch', toolName: 'run_shell', riskLevel: 'L3',
        commandOrPath: 'git clean -fdx', allowSession: true,
      }));
      callbacks.emit('text_delta', { delta: '完成' });
    },
  };
  const runtime = await startRuntime({ host: createKeychain(), home: join(home, 'data'), externalHarnesses: [fake] });
  t.after(async () => { await runtime.close(); rmSync(home, { recursive: true, force: true }); });
  const { baseUrl, token } = runtime.config;
  const raw = (path, method = 'GET', body) => fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000),
  });
  const api = async (...args) => (await raw(...args)).json();
  await api('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath });
  const { data: workspace } = await api('/workspaces', 'POST', { name: '实时权限', kind: 'coding', rootPath: root });
  const { data: session } = await api('/sessions', 'POST', { workspaceId: workspace.id, permissionMode: 'workspace' });
  const path = '/sessions/' + session.id;
  const { data: sent } = await api(path + '/messages', 'POST', { harnessId: 'codex', content: '先审批再切换权限' });
  assert.equal(sent.accepted, true);

  let pending = [];
  for (let attempt = 0; attempt < 100; attempt++) {
    pending = (await api(path + '/approvals')).data;
    if (pending.length) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(pending.length, 1);
  assert.equal(pending[0].callId, 'before-switch');
  assert.equal((await api(path, 'PATCH', { permissionMode: 'full' })).data.permissionMode, 'full');

  let terminal;
  for (let attempt = 0; attempt < 100; attempt++) {
    const events = (await api(path + '/events')).data;
    terminal = events.find(event => event.payload.turnId === sent.turnId &&
      ['turn_completed', 'turn_error'].includes(event.type));
    if (terminal) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(terminal?.type, 'turn_completed', terminal?.payload?.message);
  assert.deepEqual(approvals, [true, true]);
  assert.deepEqual((await api(path + '/approvals')).data, []);
});

test('手动修改会话标题锁定 title_auto=0 防止覆盖，外部引擎无内置模型时自动降级总结标题', { timeout: 20_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-router-titles-'));
  const fake = {
    id: 'codex', name: 'Codex',
    async probe() { return { id: 'codex' }; },
    async run(_req, callbacks) {
      callbacks.bind('t-title');
      callbacks.delivered?.();
      callbacks.emit('text_delta', { delta: '已完成实现' });
    },
  };
  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [fake] });
  t.after(async () => { await runtime.close(); rmSync(home, { recursive: true, force: true }); });
  const { baseUrl, token } = runtime.config;
  const raw = (path, method = 'GET', body) => fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
  });
  const api = async (...args) => (await raw(...args)).json();
  await api('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath });

  // 1. 无内置模型时，外部引擎首轮结束后降级提炼标题并推送 session_title_updated
  const { data: s1 } = await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
  const s1Events = stream(await raw('/sessions/' + s1.id + '/stream'));
  await api('/sessions/' + s1.id + '/messages', 'POST', { harnessId: 'codex', content: '# 修复底部遮挡与模型上下文窗口' });
  let autoTitle = '';
  for await (const frame of s1Events) {
    if (frame.type === 'session_title_updated') {
      autoTitle = frame.data.title;
      break;
    }
  }
  assert.equal(autoTitle, '修复底部遮挡与模型上下文窗口');
  assert.equal((await api('/sessions')).data.find(s => s.id === s1.id).title, autoTitle);

  // 2. 手动改名将 title_auto 置 0，且广播 session_title_updated；后续外部引擎轮次不得覆盖
  const { data: s2 } = await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
  const s2Events = stream(await raw('/sessions/' + s2.id + '/stream'));
  const renamed = await api('/sessions/' + s2.id, 'PATCH', { title: '手动命名会话' });
  assert.equal(renamed.code, 0);
  assert.equal(renamed.data.title, '手动命名会话');
  for await (const frame of s2Events) {
    if (frame.type === 'session_title_updated') {
      assert.equal(frame.data.title, '手动命名会话');
      break;
    }
  }
  await api('/sessions/' + s2.id + '/messages', 'POST', { harnessId: 'codex', content: '不应覆盖手动标题' });
  for (let i = 0; i < 60; i++) {
    const { data: evs } = await api('/sessions/' + s2.id + '/events');
    if (evs.some(e => e.type === 'turn_completed')) break;
    await new Promise(r => setTimeout(r, 25));
  }
  await new Promise(r => setTimeout(r, 120));
  assert.equal((await api('/sessions')).data.find(s => s.id === s2.id).title, '手动命名会话');
});

test('首条消息在任务完成前立即生成标题，续发消息不再重复生成', { timeout: 20_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-router-title-early-'));
  const allowFirstFinish = Promise.withResolvers();
  let runs = 0;
  const fake = {
    id: 'codex', name: 'Codex',
    async probe() { return { id: 'codex' }; },
    async run(request, callbacks) {
      runs += 1;
      callbacks.bind('t-title-' + runs);
      callbacks.delivered?.();
      callbacks.emit('text_delta', { delta: '正在处理' });
      if (runs === 1) {
        await Promise.race([
          allowFirstFinish.promise,
          new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true })),
        ]);
      }
    },
  };
  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [fake] });
  t.after(async () => { await runtime.close(); rmSync(home, { recursive: true, force: true }); });
  const { baseUrl, token } = runtime.config;
  const raw = (path, method = 'GET', body) => fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
  });
  const api = async (...args) => (await raw(...args)).json();
  await api('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath });

  const { data: session } = await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
  const events = stream(await raw('/sessions/' + session.id + '/stream'));
  await api('/sessions/' + session.id + '/messages', 'POST', {
    harnessId: 'codex', content: '# 修复底部遮挡与模型上下文窗口',
  });
  let firstTitle = '';
  for await (const frame of events) {
    if (frame.type === 'session_title_updated') {
      firstTitle = frame.data.title;
      break;
    }
  }
  assert.equal(firstTitle, '修复底部遮挡与模型上下文窗口');
  const beforeFinish = (await api('/sessions/' + session.id + '/events')).data;
  assert.equal(beforeFinish.some(event => event.type === 'turn_completed'), false,
    '临时标题必须在首轮任务完成前推送，而不是等轮次结束');
  assert.equal((await api('/sessions')).data.find(item => item.id === session.id).title, firstTitle);

  allowFirstFinish.resolve();
  for (let attempt = 0; attempt < 100; attempt++) {
    const list = (await api('/sessions/' + session.id + '/events')).data;
    if (list.some(event => event.type === 'turn_completed')) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await api('/sessions/' + session.id + '/messages', 'POST', {
    harnessId: 'codex', content: '请继续执行上面尚未完成的任务',
  });
  for (let attempt = 0; attempt < 100; attempt++) {
    const list = (await api('/sessions/' + session.id + '/events')).data;
    if (list.filter(event => event.type === 'turn_completed').length >= 2) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(runs, 2);
  const afterSecond = (await api('/sessions/' + session.id + '/events')).data;
  assert.equal(afterSecond.filter(event => event.type === 'session_title_updated').length, 1,
    '续发消息不应再次生成标题');
  assert.equal((await api('/sessions')).data.find(item => item.id === session.id).title, firstTitle);
});

test('支持实时引导的外部引擎在送达后通过 turn/steer 插入当前轮，送达前明确拒绝', { timeout: 20_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-router-steer-'));
  const allowDelivered = Promise.withResolvers();
  const adapterReady = Promise.withResolvers();
  const steerReady = Promise.withResolvers();
  const steerReceived = Promise.withResolvers();
  const finishTurn = Promise.withResolvers();
  const fake = {
    id: 'codex', name: 'Codex',
    capabilities: {
      canBeMaster: true, canInjectMcp: false, supportsResume: true, supportsApprovals: true,
      supportsStreaming: true, supportsOfficeAndBrowser: false, supportsSteering: true,
    },
    async probe(config) { return { id: 'codex', defaultModel: config.defaultModel || 'small' }; },
    async run(_request, callbacks) {
      callbacks.bind('steer-thread');
      adapterReady.resolve();
      await allowDelivered.promise;
      callbacks.delivered?.();
      callbacks.setSteer?.(async content => {
        steerReceived.resolve(content);
      });
      steerReady.resolve();
      const content = await steerReceived.promise;
      callbacks.setSteer(undefined);
      callbacks.emit('text_delta', { delta: '已按引导继续' });
      assert.equal(content, '必须使用 Java 8');
      await finishTurn.promise;
    },
  };
  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [fake] });
  t.after(async () => { await runtime.close(); rmSync(home, { recursive: true, force: true }); });
  const { baseUrl, token } = runtime.config;
  const api = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
  })).json();
  await api('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath });
  const { data: session } = await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
  const path = '/sessions/' + session.id;
  const accepted = await api(path + '/messages', 'POST', { harnessId: 'codex', content: '先做任务' });
  assert.equal(accepted.code, 0, accepted.message);
  const { turnId } = accepted.data;
  await adapterReady.promise;

  const initial = (await api(path + '/turn-input')).data;
  assert.equal(initial.turn.guidanceReady, false);
  const early = await api(path + '/guidance', 'POST', { turnId, content: '必须使用 Java 8', harnessId: 'codex' });
  assert.equal(early.code, 40901);

  allowDelivered.resolve();
  await steerReady.promise;
  const ready = (await api(path + '/turn-input')).data;
  assert.equal(ready.turn.guidanceReady, true);
  assert.ok(ready.revision > initial.revision);
  const guided = await api(path + '/guidance', 'POST', { turnId, content: '必须使用 Java 8', harnessId: 'codex' });
  assert.equal(guided.code, 0, guided.message);
  assert.equal(guided.data.mode, 'live');
  assert.equal(guided.data.instruction.content, '必须使用 Java 8');
  assert.equal(await steerReceived.promise, '必须使用 Java 8');
  const disabled = (await api(path + '/turn-input')).data;
  assert.equal(disabled.turn.guidanceReady, false);
  assert.ok(disabled.revision > ready.revision);
  finishTurn.resolve();

  for (let attempt = 0; attempt < 100; attempt++) {
    const { data: events } = await api(path + '/events');
    if (events.some(event => event.payload.turnId === turnId && event.type === 'turn_completed')) {
      const instruction = events.find(event => event.type === 'turn_instruction');
      assert.equal(instruction.payload.turnId, turnId);
      assert.equal(instruction.payload.content, '必须使用 Java 8');
      assert.deepEqual((await api(path + '/queue')).data.items, []);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail('轮次未结束');
});

test('只受理未送达的引导按真实进度记录：送达后才写入对话记录，未送达保留原文', { timeout: 20_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-router-guidance-'));
  const steerReady = Promise.withResolvers();
  const finishTurn = Promise.withResolvers();
  const sent = [];
  const lost = [];
  let rejectNext = false;
  let loseNext = false;
  const fake = {
    id: 'codex', name: 'Codex',
    capabilities: {
      canBeMaster: true, canInjectMcp: false, supportsResume: true, supportsApprovals: true,
      supportsStreaming: true, supportsOfficeAndBrowser: false, supportsSteering: true,
    },
    async probe(config) { return { id: 'codex', defaultModel: config.defaultModel || 'small' }; },
    async run(_request, callbacks) {
      callbacks.bind('steer-thread');
      callbacks.delivered?.();
      callbacks.setSteer?.(content => {
        if (rejectNext) {
          rejectNext = false;
          throw new Error('引擎未接受这条引导');
        }
        if (loseNext) {
          loseNext = false;
          // 与 Pi 丢回执一致：引导已写入引擎输入通道，回执要等本轮结束才给出，且结果未知。
          const reply = Promise.withResolvers();
          lost.push({ content, reply });
          return reply.promise;
        }
        // 与 Pi 一致：受理只表示已排队，送达与否稍后才知道。
        const settled = Promise.withResolvers();
        sent.push({ content, settled });
        return { receipt: 'accepted', settled: settled.promise };
      });
      steerReady.resolve();
      await finishTurn.promise;
      callbacks.emit('text_delta', { delta: '引导测试完成' });
      for (const { reply } of lost) reply.resolve({ receipt: 'unknown', settled: Promise.resolve('uncertain') });
    },
  };
  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [fake] });
  t.after(async () => { finishTurn.resolve(); await runtime.close(); rmSync(home, { recursive: true, force: true }); });
  const { baseUrl, token } = runtime.config;
  const api = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
  })).json();
  const until = async check => {
    for (let attempt = 0; attempt < 150; attempt++) {
      const value = await check();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('等待状态超时');
  };
  await api('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath });
  const { data: session } = await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
  const path = '/sessions/' + session.id;
  const accepted = await api(path + '/messages', 'POST', { harnessId: 'codex', content: '先做任务' });
  assert.equal(accepted.code, 0, accepted.message);
  const { turnId } = accepted.data;
  await steerReady.promise;
  const instructionEvents = async () => (await api(path + '/events')).data
    .filter(event => event.type === 'turn_instruction');
  const operation = requestId => api(path + '/turn-input/operations/' + requestId);

  const body = { turnId, content: '只列名称', harnessId: 'codex', requestId: 'guide-1' };
  const first = await api(path + '/guidance', 'POST', body);
  assert.equal(first.code, 0, first.message);
  assert.equal(first.data.mode, 'live');
  assert.equal(first.data.instruction, undefined);
  assert.equal(first.data.operation.state, 'accepted');
  assert.equal(first.data.operation.content, '只列名称');
  assert.deepEqual(await instructionEvents(), []);
  // 断线重试命中原记录：不再次发送，版本不变。
  const again = await api(path + '/guidance', 'POST', body);
  assert.equal(again.data.operation.revision, first.data.operation.revision);
  assert.equal(sent.length, 1);
  const conflict = await api(path + '/guidance', 'POST', { ...body, content: '改写后的内容' });
  assert.equal(conflict.code, 40901);
  assert.equal(conflict.reason, 'REQUEST_ID_CONFLICT');
  // 送达事件按内容对应，前一条了结前不接受并行引导。
  const parallel = await api(path + '/guidance', 'POST', { ...body, requestId: 'guide-2', content: '另一条' });
  assert.equal(parallel.code, 40901);
  assert.equal(parallel.reason, 'OPERATION_ACTIVE');

  sent[0].settled.resolve('delivered');
  const delivered = await until(async () => (await operation('guide-1')).data.state === 'delivered' &&
    (await instructionEvents()).length === 1);
  assert.equal(delivered, true);
  const instruction = (await instructionEvents())[0];
  assert.equal(instruction.payload.turnId, turnId);
  assert.equal(instruction.payload.content, '只列名称');
  assert.equal((await operation('guide-1')).data.content, undefined);
  sent[0].settled.resolve('delivered');
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal((await instructionEvents()).length, 1, '送达结果重复到达时只记录一次');

  // 本轮结束仍未送达：保留原文和原因，不写入对话记录。
  const second = await api(path + '/guidance', 'POST', { ...body, requestId: 'guide-3', content: '补充说明' });
  assert.equal(second.data.operation.state, 'accepted');
  sent[1].settled.resolve('missed');
  const missed = await until(async () => (await operation('guide-3')).data.state === 'missed' &&
    (await operation('guide-3')).data);
  assert.match(missed.message, /没有送达/u);
  assert.equal(missed.content, '补充说明');
  assert.equal((await instructionEvents()).length, 1);
  assert.equal((await api(path + '/turn-input')).data.operations.map(item => item.state).join(), 'delivered,missed');
  // 结果确认后不再展示，但记录保留：同一标识的重试只查到结果，不会再次发送。
  assert.equal((await api(path + '/turn-input/operations/guide-3/resolve', 'POST',
    { revision: missed.revision, action: 'acknowledge' })).code, 0);
  const hidden = (await operation('guide-3')).data;
  assert.equal(hidden.state, 'missed');
  assert.equal(hidden.content, undefined);
  assert.equal((await api(path + '/turn-input')).data.operations.some(item => item.requestId === 'guide-3'), false);
  const replayed = await api(path + '/guidance', 'POST', { ...body, requestId: 'guide-3', content: '补充说明' });
  assert.equal(replayed.data.replayed, true);
  assert.equal(replayed.data.operation.state, 'missed');
  assert.equal(sent.length, 2);

  // 引擎拒绝引导：返回错误，登记被移除，同一标识可以重试。
  rejectNext = true;
  const failed = await api(path + '/guidance', 'POST', { ...body, requestId: 'guide-4', content: '会被拒绝' });
  assert.equal(failed.code, 50001);
  assert.equal((await operation('guide-4')).code, 40401);
  assert.equal((await instructionEvents()).length, 1);
  const retried = await api(path + '/guidance', 'POST', { ...body, requestId: 'guide-4', content: '会被拒绝' });
  assert.equal(retried.data.operation.state, 'accepted');
  sent[2].settled.resolve('missed');
  await until(async () => (await operation('guide-4')).data.state === 'missed');

  // 引擎读到引导后、回执前断开：不按拒绝删除记录，保留原文并标记待核对，也不写入对话记录。
  loseNext = true;
  const pending = api(path + '/guidance', 'POST', { ...body, requestId: 'guide-5', content: '回执前断开' });
  await until(async () => lost.length === 1);
  assert.equal((await operation('guide-5')).data.state, 'pending');
  finishTurn.resolve();
  const unknown = await pending;
  assert.equal(unknown.code, 0, unknown.message);
  assert.equal(unknown.data.operation.state, 'uncertain');
  assert.equal(unknown.data.operation.reasonCode, 'DELIVERY_UNKNOWN');
  assert.match(unknown.data.operation.message, /无法确认/u);
  assert.equal(unknown.data.operation.content, '回执前断开');
  assert.equal(unknown.data.instruction, undefined);
  // 相同标识的重试命中原记录：不再发送，也不自动重发。
  loseNext = true;
  const afterLost = await api(path + '/guidance', 'POST', { ...body, requestId: 'guide-5', content: '回执前断开' });
  assert.equal(afterLost.data.operation.state, 'uncertain');
  assert.equal(afterLost.data.operation.revision, unknown.data.operation.revision);
  assert.equal(lost.length, 1);
  // 未知结果与未送达一样可以取回原文或确认，不能在未知时被当作已送达。
  assert.equal((await api(path + '/turn-input/operations/guide-5/resolve', 'POST',
    { revision: unknown.data.operation.revision, action: 'acknowledge' })).code, 0);
  const hiddenUnknown = (await operation('guide-5')).data;
  assert.equal(hiddenUnknown.state, 'uncertain');
  assert.equal(hiddenUnknown.content, undefined);
  const replayedUnknown = await api(path + '/guidance', 'POST', { ...body, requestId: 'guide-5', content: '回执前断开' });
  assert.equal(replayedUnknown.data.replayed, true);
  assert.equal(replayedUnknown.data.operation.state, 'uncertain');
  assert.equal(lost.length, 1);
  assert.equal((await instructionEvents()).length, 1);

  await until(async () => (await api(path + '/events')).data
    .some(event => event.type === 'turn_completed' && event.payload.turnId === turnId));
  assert.deepEqual((await api(path + '/queue')).data.items, []);
});

test('等待收尾期间改了引擎配置：停止当前轮并发送不启动新轮，转为待核对，用户确认后才按新配置发送', { timeout: 20_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-router-route-'));
  const adapterReady = Promise.withResolvers();
  const finishTurn = Promise.withResolvers();
  const runs = [];
  const fake = {
    id: 'codex', name: 'Codex',
    capabilities: {
      canBeMaster: true, canInjectMcp: false, supportsResume: true, supportsApprovals: true,
      supportsStreaming: true, supportsOfficeAndBrowser: false, supportsSteering: false,
    },
    async probe(config) { return { id: 'codex', defaultModel: config.defaultModel || 'small' }; },
    async run(request, callbacks) {
      runs.push({ content: request.input.content, modelId: request.modelId });
      callbacks.bind('route-thread');
      callbacks.delivered?.();
      if (request.input.content === '先做任务') {
        // 适配器收到停止后需要一段时间才收尾。
        adapterReady.resolve();
        await finishTurn.promise;
        return;
      }
      callbacks.emit('text_delta', { delta: '已完成' });
    },
  };
  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [fake] });
  t.after(async () => { finishTurn.resolve(); await runtime.close(); rmSync(home, { recursive: true, force: true }); });
  const { baseUrl, token } = runtime.config;
  const api = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
  })).json();
  const until = async check => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const value = await check();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('等待状态超时');
  };
  await api('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath });
  const { data: session } = await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
  const path = '/sessions/' + session.id;
  const accepted = await api(path + '/messages', 'POST', { harnessId: 'codex', content: '先做任务' });
  assert.equal(accepted.code, 0, accepted.message);
  const { turnId } = accepted.data;
  await adapterReady.promise;
  const registered = await api(path + '/turn-input', 'POST', {
    requestId: 'req-route', expectedTurnId: turnId, expectedQueueRevision: 0, input: { content: '改用本地缓存' },
  });
  assert.equal(registered.code, 0, registered.message);
  assert.equal(registered.data.state, 'settling');
  assert.equal((await api(path + '/turn-input')).data.blocking, '当前轮次仍在收尾');
  // 等待收尾期间改了引擎的默认模型，属于执行配置变化。
  const changed = await api('/harnesses/codex/config', 'PATCH', { defaultModel: 'large' });
  assert.equal(changed.code, 0, changed.message);
  finishTurn.resolve();
  const blocked = await until(async () => {
    const { data } = await api(path + '/turn-input/operations/req-route');
    return data.state === 'blocked' && data;
  });
  assert.equal(blocked.reasonCode, 'ROUTE_CHANGED');
  assert.equal(blocked.content, '改用本地缓存');
  // 没有启动新轮，也没有多出一条用户消息。
  assert.deepEqual(runs.map(run => run.content), ['先做任务']);
  assert.deepEqual((await api(path + '/events')).data.filter(event => event.type === 'user_message')
    .map(event => event.payload.content), ['先做任务']);
  // 用户核对后重试：按当前配置重新冻结路由身份，新轮带着新的默认模型启动。
  const retried = await api(path + '/turn-input/operations/req-route/resolve', 'POST',
    { revision: blocked.revision, action: 'retry' });
  assert.equal(retried.code, 0, retried.message);
  assert.equal(retried.data.state, 'settling');
  const committed = await until(async () => {
    const { data } = await api(path + '/turn-input/operations/req-route');
    return data.state === 'committed' && data;
  });
  assert.ok(committed.newTurnId && committed.newTurnId !== turnId);
  assert.deepEqual(runs.map(run => run.content), ['先做任务', '改用本地缓存']);
  assert.deepEqual((await api(path + '/events')).data.filter(event => event.type === 'user_message')
    .map(event => event.payload.content), ['先做任务', '改用本地缓存']);
  await until(async () => (await api(path + '/events')).data
    .some(event => event.type === 'turn_completed' && event.payload.turnId === committed.newTurnId));
});

test('不支持实时引导的外部引擎会明确降级，将引导排到下一轮执行', { timeout: 20_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-router-steer-queue-'));
  const hold = Promise.withResolvers();
  const seen = [];
  const fake = {
    id: 'claude-code', name: 'Claude Code',
    capabilities: {
      canBeMaster: true, canInjectMcp: false, supportsResume: true, supportsApprovals: true,
      supportsStreaming: true, supportsOfficeAndBrowser: false, supportsSteering: false,
    },
    async probe(config) { return { id: 'claude-code', defaultModel: config.defaultModel || 'small' }; },
    async run(request, callbacks) {
      seen.push(request.input.content);
      callbacks.bind('claude-thread');
      callbacks.delivered?.();
      if (request.input.content === '第一轮') await hold.promise;
      callbacks.emit('text_delta', { delta: '已完成' });
    },
  };
  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [fake] });
  t.after(async () => { hold.resolve(); await runtime.close(); rmSync(home, { recursive: true, force: true }); });
  const { baseUrl, token } = runtime.config;
  const api = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
  })).json();
  await api('/harnesses/claude-code/config', 'PATCH', { executablePath: process.execPath });
  const { data: session } = await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
  const path = '/sessions/' + session.id;
  const accepted = await api(path + '/messages', 'POST', { harnessId: 'claude-code', content: '第一轮' });
  assert.equal(accepted.code, 0, accepted.message);
  for (let attempt = 0; attempt < 100 && seen.length === 0; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const guided = await api(path + '/guidance', 'POST', {
    turnId: accepted.data.turnId, content: '下一轮要求', harnessId: 'claude-code',
  });
  assert.equal(guided.code, 0, guided.message);
  assert.equal(guided.data.mode, 'queued');
  assert.equal(guided.data.queue.items[0].input.content, '下一轮要求');
  assert.equal(guided.data.queue.items[0].targetTurnId, undefined);
  // 新版客户端明确要求不降级：不支持时直接拒绝并说明没有入队，由界面保留原文。
  const rejected = await api(path + '/guidance', 'POST', {
    turnId: accepted.data.turnId, content: '不要排队', harnessId: 'claude-code', requestId: 'guide-x', fallback: 'reject',
  });
  assert.equal(rejected.code, 40901);
  assert.equal(rejected.reason, 'GUIDANCE_UNAVAILABLE');
  assert.equal((await api(path + '/queue')).data.items.length, 1);
  hold.resolve();
  for (let attempt = 0; attempt < 100 && seen.length < 2; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.deepEqual(seen, ['第一轮', '下一轮要求']);
});

test('交接卡按轮次区分同名附件，默认不重传，确认后在送达时完成交接', { timeout: 20_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-router-handoff-card-'));
  const codexRequests = [];
  const delayedDelivery = Promise.withResolvers();
  const claude = {
    id: 'claude-code', name: 'Claude Code',
    async probe(config) { return { id: 'claude-code', defaultModel: config.defaultModel || 'small' }; },
    async run(_request, callbacks) {
      callbacks.bind('claude-thread');
      callbacks.delivered?.();
      callbacks.emit('text_delta', { delta: '已完成' });
    },
  };
  const codex = {
    id: 'codex', name: 'Codex',
    async probe(config) { return { id: 'codex', defaultModel: config.defaultModel || 'small' }; },
    async run(request, callbacks) {
      codexRequests.push({
        content: request.input.content,
        attachments: request.input.attachments ?? [],
        systemAppend: request.systemAppend ?? '',
        handoffPrefix: request.handoffPrefix ?? '',
      });
      if (request.input.content === '发送前失败') {
        callbacks.bind('unsent');
        throw new Error('发送前断线');
      }
      if (request.input.content === '延迟送达') await delayedDelivery.promise;
      callbacks.bind('codex-thread');
      callbacks.delivered?.();
      callbacks.emit('text_delta', { delta: '已完成' });
    },
  };
  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [claude, codex] });
  t.after(async () => { await runtime.close(); rmSync(home, { recursive: true, force: true }); });
  const { baseUrl, token } = runtime.config;
  const api = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
  })).json();
  for (const id of ['claude-code', 'codex']) {
    assert.equal((await api('/harnesses/' + id + '/config', 'PATCH', { executablePath: process.execPath })).code, 0);
  }
  const { data: session } = await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
  const path = '/sessions/' + session.id;
  const upload = async content => api(path + '/attachments', 'POST', {
    fileName: '需求.txt', mime: 'text/plain',
    size: Buffer.byteLength(content), base64Data: Buffer.from(content).toString('base64'),
  });
  const waitTurn = async turnId => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const { data: events } = await api(path + '/events');
      const terminal = events.find(event => event.payload.turnId === turnId &&
        ['turn_completed', 'turn_error'].includes(event.type));
      if (terminal) return terminal;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('轮次未结束');
  };
  const send = async (content, attachments) => {
    const accepted = await api(path + '/messages', 'POST', { harnessId: 'codex', content, attachments });
    assert.equal(accepted.code, 0, accepted.message);
    return waitTurn(accepted.data.turnId);
  };

  const first = await upload('第一版需求');
  const second = await upload('第二版需求');
  const quotedTurn = [
    '第一轮，请核对这个返回值。',
    '',
    '> 引用 `src/OrderService.java:42–43`',
    '```java',
    'return order.total();',
    '```',
  ].join('\n');
  for (const [content, attachment] of [[quotedTurn, first], ['第二轮', second]]) {
    const accepted = await api(path + '/messages', 'POST', {
      harnessId: 'claude-code', content, attachments: [{ kind: 'file', id: attachment.data.id }],
    });
    assert.equal(accepted.code, 0, accepted.message);
    assert.equal((await waitTurn(accepted.data.turnId)).type, 'turn_completed');
  }
  assert.equal((await api(path + '/harness', 'POST', { harnessId: 'codex' })).code, 0);

  const card = (await api(path + '/handoff-card?harnessId=codex')).data;
  assert.deepEqual(card.attachments.map(item => [item.round, item.name]), [
    [1, '需求.txt'], [2, '需求.txt'],
  ]);
  assert.deepEqual(card.codeReferences.map(item => [
    item.round, item.role, item.reference, item.language,
  ]), [
    [1, 'user', 'src/OrderService.java:42–43', 'java'],
  ]);
  assert.deepEqual(card.pending, []);
  assert.doesNotMatch(JSON.stringify(card), /\/Users\/|creaone-attachments/u);

  await send('普通继续');
  assert.deepEqual(codexRequests.at(-1).attachments, []);
  assert.doesNotMatch(codexRequests.at(-1).systemAppend, /需求\.txt: /u);

  const selected = card.attachments.find(item => item.round === 2);
  const confirmed = await api(path + '/handoff-confirm', 'POST', {
    harnessId: 'codex', kind: 'attachment', sourceSeq: selected.seq, attachmentId: selected.attachmentId,
  });
  assert.equal(confirmed.code, 0, confirmed.message);
  assert.equal(confirmed.data.pending.length, 1);
  assert.match(confirmed.data.pending[0].label, /第 2 轮 · 需求\.txt/u);

  // 普通断线（已 bind、无送达回执、无确知未送达证据）送达未知：交接项保留
  // paused 待核对并在卡上可见，下一条消息不自动重复注入附件。
  const failed = await send('发送前失败');
  assert.equal(failed.type, 'turn_error');
  assert.deepEqual(codexRequests.at(-1).attachments, [{ kind: 'file', id: second.data.id }]);
  assert.match(codexRequests.at(-1).systemAppend, /需求\.txt: /u);
  const pausedCard = (await api(path + '/handoff-card?harnessId=codex')).data;
  assert.equal(pausedCard.pending.length, 1);
  assert.equal(pausedCard.pending[0].status, 'paused');

  assert.equal((await send('继续交付')).type, 'turn_completed');
  assert.deepEqual(codexRequests.at(-1).attachments, [], '送达未知不得自动重发附件');
  assert.equal((await api(path + '/handoff-card?harnessId=codex')).data.pending[0].status, 'paused');

  // 用户明确重选后才随下一条消息注入一次。
  const reselected = await api(path + '/handoff-confirm', 'POST', {
    harnessId: 'codex', kind: 'reselect', id: pausedCard.pending[0].id,
  });
  assert.equal(reselected.code, 0, reselected.message);
  assert.equal(reselected.data.pending[0].status, 'pending');
  assert.equal((await send('重选后交付')).type, 'turn_completed');
  assert.deepEqual(codexRequests.at(-1).attachments, [{ kind: 'file', id: second.data.id }]);
  assert.equal((await api(path + '/handoff-card?harnessId=codex')).data.pending.length, 0);

  await send('后续');
  assert.deepEqual(codexRequests.at(-1).attachments, []);
  assert.doesNotMatch(codexRequests.at(-1).systemAppend, /需求\.txt: /u);

  const codeReference = card.codeReferences[0];
  const injected = await api(path + '/handoff-confirm', 'POST', {
    harnessId: 'codex', kind: 'code', sourceSeq: codeReference.seq,
    referenceId: codeReference.id, excerpt: '前端伪造的代码内容',
  });
  assert.equal(injected.code, 40001);
  const confirmedCode = await api(path + '/handoff-confirm', 'POST', {
    harnessId: 'codex', kind: 'code', sourceSeq: codeReference.seq, referenceId: codeReference.id,
  });
  assert.equal(confirmedCode.code, 0, confirmedCode.message);
  assert.equal(confirmedCode.data.pending.length, 1);
  assert.match(confirmedCode.data.pending[0].label, /第 1 轮 · 用户代码引用/u);

  assert.equal((await send('继续处理这段代码')).type, 'turn_completed');
  assert.match(codexRequests.at(-1).handoffPrefix, /\[用户确认交接的代码引用\]/u);
  assert.match(codexRequests.at(-1).handoffPrefix, /src\/OrderService\.java:42–43/u);
  assert.match(codexRequests.at(-1).handoffPrefix, /return order\.total\(\);/u);
  assert.doesNotMatch(codexRequests.at(-1).handoffPrefix, /整份文件内容/u);
  assert.equal((await api(path + '/handoff-card?harnessId=codex')).data.pending.length, 0);

  await send('后续普通消息');
  assert.doesNotMatch(codexRequests.at(-1).handoffPrefix, /\[用户确认交接的代码引用\]/u);

  const confirmedAgain = await api(path + '/handoff-confirm', 'POST', {
    harnessId: 'codex', kind: 'code', sourceSeq: codeReference.seq, referenceId: codeReference.id,
  });
  const selectionId = confirmedAgain.data.pending[0].id;
  const delayed = await api(path + '/messages', 'POST', { harnessId: 'codex', content: '延迟送达' });
  assert.equal(delayed.code, 0, delayed.message);
  let sending;
  for (let attempt = 0; attempt < 50; attempt++) {
    sending = (await api(path + '/handoff-card?harnessId=codex')).data.pending.find(item => item.id === selectionId);
    if (sending?.status === 'sending') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(sending?.status, 'sending');
  const cancel = await api(path + '/handoff-cancel', 'POST', { harnessId: 'codex', id: selectionId });
  assert.equal(cancel.code, 40901);
  delayedDelivery.resolve();
  assert.equal((await waitTurn(delayed.data.turnId)).type, 'turn_completed');
  assert.equal((await api(path + '/handoff-card?harnessId=codex')).data.pending.length, 0);
});

test('外部引擎送达时如实报告上下文衔接：续接原线程、交接新线程与续接失败', { timeout: 30000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-router-context-status-')));
  const fake = id => ({
    id, name: id,
    async probe(config) { return { id, defaultModel: config.defaultModel }; },
    async run(request, callbacks) {
      if (request.externalSessionId && request.input.content === '续接会失败') callbacks.resumeFallback();
      callbacks.bind(request.externalSessionId ?? id + '-thread');
      callbacks.delivered?.();
      callbacks.emit('text_delta', { delta: id + ' 的答复' });
    },
  });
  const runtime = await startRuntime({
    host: createKeychain(), home, externalHarnesses: [fake('claude-code'), fake('codex')],
  });
  t.after(async () => { await runtime.close(); rmSync(home, { recursive: true, force: true }); });
  const { baseUrl, token } = runtime.config;
  const request = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
  })).json();
  for (const id of ['claude-code', 'codex']) {
    assert.equal((await request('/harnesses/' + id + '/config', 'PATCH', {
      executablePath: process.execPath, defaultModel: 'fake',
    })).code, 0);
  }
  const { data: session } = await request('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
  const path = '/sessions/' + session.id;
  const turn = async (harnessId, content) => {
    const response = await fetch(baseUrl + path + '/stream', {
      headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(15000),
    });
    const accepted = await request(path + '/messages', 'POST', { harnessId, content });
    assert.equal(accepted.code, 0, accepted.message);
    const statuses = [];
    for await (const frame of stream(response)) {
      if (frame.data.turnId !== accepted.data.turnId) continue;
      if (frame.type === 'context_status') statuses.push(frame.data);
      if (frame.type === 'turn_error') assert.fail(frame.data.message);
      if (frame.type === 'turn_completed') return statuses;
    }
    assert.fail('缺少轮次结束事件');
  };
  // 首次使用引擎时新建会话，没有上下文衔接，不报告状态。
  assert.deepEqual(await turn('codex', '第一问'), []);
  // 同一引擎继续：在引擎原线程里续接。
  assert.deepEqual((await turn('codex', '继续')).map(status => [status.kind, status.state]), [['resume', 'completed']]);
  // 换引擎：把交接上下文交给新的引擎线程。
  assert.deepEqual((await turn('claude-code', '换引擎继续')).map(status => [status.kind, status.state]),
    [['handoff', 'completed']]);
  // 引擎续接失败后另起会话：不能算按原样衔接。
  const failed = await turn('claude-code', '续接会失败');
  assert.deepEqual(failed.map(status => [status.kind, status.state]), [['resume', 'failed']]);
  assert.match(failed[0].detail, /引擎未能续接原线程/u);
  assert.ok(failed.every(status => status.harnessId === 'claude-code' && status.sessionId === session.id));
});

test('模型请求性能按会话与轮次独立归因，整轮降级值不伪造模型 TPS', { timeout: 30000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-router-throughput-'));
  const fake = {
    id: 'codex', name: 'Codex',
    async probe() { return { id: 'codex' }; },
    async run(request, callbacks) {
      callbacks.bind('throughput-thread');
      callbacks.delivered?.();
      if (request.input.content === '整轮降级') {
        callbacks.emit('text_delta', { delta: '只有适配器整轮统计，没有请求边界与请求 ID。'.repeat(4) });
        callbacks.usage?.({ inputTokens: 50, outputTokens: 80 });
        return;
      }
      const base = performance.now();
      const report = (id, start, first, last, outputTokens) => {
        callbacks.metric?.({ type: 'start', requestId: id, source: 'adapter', at: base + start });
        callbacks.metric?.({ type: 'output', requestId: id, at: base + first, delta: '首个有效增量' });
        callbacks.metric?.({ type: 'output', requestId: id, at: base + last, delta: '末个有效增量' });
        callbacks.metric?.({ type: 'usage', requestId: id, outputTokens });
        callbacks.metric?.({ type: 'finish', requestId: id, outcome: 'complete' });
      };
      if (request.input.content === '加权多请求') {
        report('req-fast', 0, 1_000, 3_000, 100);
        report('req-long', 4_000, 5_000, 15_000, 200);
        callbacks.usage?.({ inputTokens: 50, outputTokens: 300 });
      } else if (request.input.content === '并行 A') {
        report('session-a', 0, 1_000, 4_000, 100);
        callbacks.usage?.({ inputTokens: 10, outputTokens: 100 });
      } else {
        report('session-b', 0, 1_000, 6_000, 300);
        callbacks.usage?.({ inputTokens: 10, outputTokens: 300 });
      }
      callbacks.emit('text_delta', { delta: '性能测试完成' });
      await new Promise(resolve => setTimeout(resolve, 25));
    },
  };
  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [fake] });
  t.after(async () => { await runtime.close(); rmSync(home, { recursive: true, force: true }); });
  const { baseUrl, token } = runtime.config;
  const request = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
  })).json();
  await request('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath });
  const createSession = async () => (await request('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID })).data;
  const send = async (sessionId, content) => {
    const result = await request(`/sessions/${sessionId}/messages`, 'POST', { content, harnessId: 'codex' });
    assert.equal(result.code, 0, result.message);
    return result;
  };
  const wait = async (sessionId, turnId) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const { data } = await request(`/sessions/${sessionId}/events`);
      const terminal = data.find(event => event.payload.turnId === turnId &&
        ['turn_completed', 'turn_error'].includes(event.type));
      if (terminal) return terminal;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('轮次未结束');
  };
  const stats = async sessionId => (await request('/sessions')).data.find(item => item.id === sessionId).stats;

  const session = await createSession();
  const weighted = await send(session.id, '加权多请求');
  assert.equal((await wait(session.id, weighted.data.turnId)).type, 'turn_completed');
  const weightedStats = await stats(session.id);
  assert.equal(weightedStats.throughput.model.tokensPerSec, 25);
  assert.equal(weightedStats.throughput.model.outputTokens, 300);
  assert.ok(Math.abs(weightedStats.throughput.model.decodeMs - 12_000) < 1e-6);
  assert.ok(Math.abs(weightedStats.throughput.model.ttftMs - 1_000) < 1e-6);
  assert.equal(weightedStats.throughput.model.requestCount, 2);
  assert.notEqual(weightedStats.throughput.turnAverage.tokensPerSec, 25);

  const fallback = await send(session.id, '整轮降级');
  assert.equal((await wait(session.id, fallback.data.turnId)).type, 'turn_completed');
  const fallbackStats = await stats(session.id);
  assert.equal(fallbackStats.throughput.model, undefined);
  assert.ok(fallbackStats.throughput.turnAverage.tokensPerSec > 0);

  const second = await createSession();
  const third = await createSession();
  const parallelA = send(second.id, '并行 A');
  const parallelB = send(third.id, '并行 B');
  await Promise.all([
    parallelA.then(result => wait(second.id, result.data.turnId)),
    parallelB.then(result => wait(third.id, result.data.turnId)),
  ]);
  assert.equal((await stats(second.id)).throughput.model.tokensPerSec, 33.3);
  assert.equal((await stats(third.id)).throughput.model.tokensPerSec, 60);
});

test('Codex 会话常驻设置经 API 持久化，并在运行时重启后恢复给适配器', { timeout: 20000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-router-keepalive-'));
  const calls = [];
  const fake = {
    id: 'codex', name: 'Codex',
    setAgentKeepAlive(sessionId, keepAlive) {
      calls.push({ sessionId, keepAlive });
    },
    async probe() { return { id: 'codex' }; },
    async run(request, callbacks) {
      callbacks.bind('thread');
      callbacks.delivered?.();
      callbacks.emit('text_delta', { delta: '完成' });
    },
  };
  let runtime;
  t.after(async () => {
    await runtime?.close();
    rmSync(home, { recursive: true, force: true });
  });
  const start = async () => {
    runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [fake] });
    const { baseUrl, token } = runtime.config;
    const api = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
      method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    })).json();
    await api('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath });
    return api;
  };

  let api = await start();
  const created = await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'codex' });
  assert.equal(created.code, 0, created.message);
  const sessionId = created.data.id;
  const enabled = await api(`/sessions/${sessionId}`, 'PATCH', { agentKeepAlive: true });
  assert.equal(enabled.code, 0, enabled.message);
  assert.equal(enabled.data.agentKeepAlive, true);
  assert.equal(calls.at(-1)?.sessionId, sessionId);
  assert.equal(calls.at(-1)?.keepAlive, true);

  await runtime.close();
  runtime = undefined;
  calls.length = 0;
  api = await start();
  assert.deepEqual(calls.at(-1), { sessionId, keepAlive: true });
  assert.equal((await api('/sessions')).data.find(item => item.id === sessionId)?.agentKeepAlive, true);

  const disabled = await api(`/sessions/${sessionId}`, 'PATCH', { agentKeepAlive: false });
  assert.equal(disabled.code, 0, disabled.message);
  assert.equal(disabled.data.agentKeepAlive, undefined);
  assert.deepEqual(calls.at(-1), { sessionId, keepAlive: false });

  // 删除会话（包括工作空间级联删除走同一个 forget 路径）必须释放常驻标记，避免适配器长期保留连接。
  await api(`/sessions/${sessionId}`, 'PATCH', { agentKeepAlive: true });
  const removed = await api(`/sessions/${sessionId}`, 'DELETE');
  assert.equal(removed.code, 0, removed.message);
  assert.deepEqual(calls.at(-1), { sessionId, keepAlive: false });
});

const waitForRouterTurn = async (api, sessionId, turnId) => {
  for (let attempt = 0; attempt < 150; attempt++) {
    const events = (await api(`/sessions/${sessionId}/events`)).data;
    const terminal = events.find(event => event.payload.turnId === turnId &&
      ['turn_completed', 'turn_error'].includes(event.type));
    if (terminal) return terminal;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail('轮次未结束');
};

const makeDelayedMcpAdapter = ({ id, name = id, kind = 'cli', probeCanInjectMcp, onRun }) => {
  const capabilities = {
    canBeMaster: true, canBeWorker: true, canInjectMcp: false, supportsResume: true,
    supportsApprovals: true, supportsStreaming: true, supportsOfficeAndBrowser: false,
  };
  return {
    id, name, kind, capabilities,
    async probe() {
      return {
        id, name, available: true, authenticated: true, nativeAuthenticated: true,
        defaultModel: 'mock-model',
        models: [{ id: 'mock-model', name: 'Mock Model', isDefault: true }],
        capabilities: { ...capabilities, canInjectMcp: probeCanInjectMcp },
      };
    },
    resolveExecutable() { return process.execPath; },
    run(request, callbacks) { return onRun(request, callbacks); },
  };
};

test('Pi 与 ACP 延迟确认无 MCP 时仍投递单 Agent 指引与原生子代理边界', { timeout: 30_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-router-delayed-no-mcp-'));
  const seen = new Map();
  const adapters = [
    ['pi', 'cli'],
    ['opencode', 'acp'],
  ].map(([id, kind]) => makeDelayedMcpAdapter({
    id, kind, probeCanInjectMcp: false,
    onRun(request, callbacks) {
      seen.set(id, {
        systemAppend: request.systemAppend ?? '',
        hasEnableMcp: typeof request.enableMcp === 'function',
        mcpServers: Object.keys(request.mcpServers ?? {}),
      });
      callbacks.bind(id + '-thread');
      callbacks.delivered?.();
      callbacks.emit('text_delta', { delta: '单 Agent 已完成' });
    },
  }));
  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: adapters });
  t.after(async () => {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });
  const { baseUrl, token } = runtime.config;
  const api = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000),
  })).json();

  for (const adapter of adapters) {
    const configured = await api(`/harnesses/${adapter.id}/config`, 'PATCH', {
      executablePath: process.execPath,
    });
    assert.equal(configured.code, 0, configured.message);
    const { data: session } = await api('/sessions', 'POST', {
      workspaceId: PERSONAL_WORKSPACE_ID, harnessId: adapter.id,
    });
    const accepted = await api(`/sessions/${session.id}/messages`, 'POST', {
      harnessId: adapter.id, collaborationMode: 'single', content: '只解释，不派单',
    });
    assert.equal(accepted.code, 0, accepted.message);
    assert.equal((await waitForRouterTurn(api, session.id, accepted.data.turnId)).type, 'turn_completed');
    const result = seen.get(adapter.id);
    assert.match(result.systemAppend, /单 Agent 模式：用户已选择单 Agent/u, adapter.id);
    assert.match(result.systemAppend, /原生子代理能力/u, adapter.id);
    assert.doesNotMatch(result.systemAppend,
      /creaone-orchestrator|dispatch_task|read_session_history|CreaOne 宿主工具遵守|用户设置的多 Agent 编排规则/u,
      `${adapter.id} 不得宣告未挂载的 MCP 能力`);
    assert.deepEqual(result.mcpServers, [], adapter.id);
    assert.equal(result.hasEnableMcp, adapter.kind === 'acp',
      `${adapter.id} 仅 ACP 保留握手时的延迟启用回调`);
  }
});

test('Pi 与 ACP 延迟挂载 MCP 后 resume_fallback 恢复追加块，下一次续接不重复投递', { timeout: 40_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-router-delayed-fallback-'));
  const seen = new Map();
  const fallbackPending = new Map();
  const adapters = [
    ['pi', 'cli'],
    ['opencode', 'acp'],
  ].map(([id, kind]) => makeDelayedMcpAdapter({
    id, kind, probeCanInjectMcp: true,
    onRun(request, callbacks) {
      const offered = kind === 'acp'
        ? request.enableMcp?.()
        : request.mcpServers;
      const incoming = request.externalSessionId ?? '';
      const fallback = Boolean(incoming && fallbackPending.get(id));
      if (fallback) {
        fallbackPending.set(id, false);
        callbacks.resumeFallback?.();
      }
      const bound = fallback ? `${id}-thread-new` : (incoming || `${id}-thread-old`);
      const result = {
        mcpServers: Object.keys(offered ?? {}),
        incoming,
        bound,
        fallback,
        systemAppend: request.systemAppend ?? '',
      };
      callbacks.bind(bound);
      callbacks.delivered?.();
      const values = seen.get(id) ?? [];
      values.push(result);
      seen.set(id, values);
      callbacks.emit('text_delta', { delta: `${id}-${values.length}` });
    },
  })).map(adapter => {
    adapter.resumeFallbackHandoff = true;
    fallbackPending.set(adapter.id, true);
    return adapter;
  });
  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: adapters });
  t.after(async () => {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });
  const { baseUrl, token } = runtime.config;
  const api = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000),
  })).json();

  for (const adapter of adapters) {
    const configured = await api(`/harnesses/${adapter.id}/config`, 'PATCH', {
      executablePath: process.execPath,
    });
    assert.equal(configured.code, 0, configured.message);
    const { data: session } = await api('/sessions', 'POST', {
      workspaceId: PERSONAL_WORKSPACE_ID, harnessId: adapter.id,
    });
    for (const content of ['建立线程', '回退新线程', '继续复用新线程']) {
      const accepted = await api(`/sessions/${session.id}/messages`, 'POST', {
        harnessId: adapter.id, collaborationMode: 'single', content,
      });
      assert.equal(accepted.code, 0, accepted.message);
      assert.equal((await waitForRouterTurn(api, session.id, accepted.data.turnId)).type, 'turn_completed');
    }

    const runs = seen.get(adapter.id);
    assert.equal(runs.length, 3, adapter.id);
    assert.ok(runs.every(run => run.mcpServers.includes('creaone-orchestrator')), adapter.id);
    assert.match(runs[0].systemAppend, /单 Agent 模式：用户已选择单 Agent/u, adapter.id);
    assert.match(runs[0].systemAppend, /原生子代理能力/u, adapter.id);
    assert.match(runs[0].systemAppend, /read_session_history/u, adapter.id);
    assert.match(runs[0].systemAppend, /CreaOne 宿主工具遵守/u, adapter.id);
    assert.equal(runs[1].fallback, true, adapter.id);
    assert.equal(runs[1].incoming.endsWith('-thread-old'), true, adapter.id);
    assert.equal(runs[1].bound.endsWith('-thread-new'), true, adapter.id);
    assert.match(runs[1].systemAppend, /单 Agent 模式：用户已选择单 Agent/u, adapter.id);
    assert.match(runs[1].systemAppend, /原生子代理能力/u, adapter.id);
    assert.match(runs[1].systemAppend, /read_session_history/u, adapter.id);
    assert.match(runs[1].systemAppend, /CreaOne 宿主工具遵守/u, adapter.id);
    assert.equal(runs[1].systemAppend.split('原生子代理能力').length - 1, 1, adapter.id);
    assert.equal(runs[1].systemAppend.split('read_session_history').length - 1, 1, adapter.id);
    assert.equal(runs[2].fallback, false, adapter.id);
    assert.equal(runs[2].incoming, runs[1].bound, adapter.id);
    assert.doesNotMatch(runs[2].systemAppend,
      /单 Agent 模式：用户已选择单 Agent|原生子代理能力|read_session_history|CreaOne 宿主工具遵守/u,
      `${adapter.id} 回退当轮已送达的块不得在下一轮重复投递`);
  }
});

test('C-6：ContextDelivery planDelivery 支持只读预览、唯一 attempt token 且拦截 externalSessionId 漂移', async () => {
  const { ContextDeliveryTracker } = await import('../src/runtime/context-delivery.ts');
  const manager = new ContextDeliveryTracker();
  const scope = {
    scopeKey: 'chat:s1:codex', sessionId: 's1', harnessId: 'codex', externalSessionId: 'ext-a',
  };
  const blocks = [{ key: 'k1', content: 'hello context' }];
  const plan1 = manager.planDelivery(scope, blocks);
  const preview = manager.planDelivery(scope, blocks, { preview: true });
  assert.notEqual(preview.attempt.token, plan1.attempt.token);
  // 先提交 plan1 建立基线（ext-a），后续增量计划（rebuilt=false）若回报漂移 ID 必须拒绝提交并失效作用域。
  manager.commitDelivery(plan1, 'ext-a');
  const plan2 = manager.planDelivery(scope, blocks);
  assert.equal(plan2.rebuilt, false);
  assert.notEqual(plan1.attempt, plan2.attempt, '两次真实发送必须分配独立 attempt 引用');
  assert.notEqual(plan1.attempt.token, plan2.attempt.token, '两次真实发送必须分配唯一 attempt token');
  manager.commitDelivery(plan2, 'ext-drifted');
  const afterDrift = manager.planDelivery(scope, blocks);
  assert.equal(afterDrift.rebuilt, true, '漂移拦截后下次计划必须重建并重投');
  assert.equal(afterDrift.toDeliver.length, 1);
});

function waitForP22ToolStart({ session, events, emitter }, toolStarted, turnId, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const describe = event => JSON.stringify({
      type: event.type,
      code: event.data?.code,
      message: event.data?.message,
      finishReason: event.data?.finishReason,
      turnId: event.data?.turnId,
    });
    const onTerminal = event => {
      if (event.data?.sessionId !== session.id || event.data?.turnId !== turnId) return;
      finish(reject, new Error(`工具启动前轮次已经结束: ${describe(event)}`));
    };
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      emitter.off('terminal', onTerminal);
      callback(value);
    };
    timer = setTimeout(() => {
      const observed = events.filter(event => event.data?.turnId === turnId)
        .slice(-10).map(describe).join(' | ');
      finish(reject, new Error(`等待工具启动超时；已观察事件: ${observed || '无'}`));
    }, timeoutMs);
    emitter.on('terminal', onTerminal);
    const terminal = events.find(event =>
      (event.type === 'turn_completed' || event.type === 'turn_error') && event.data?.turnId === turnId);
    if (terminal) onTerminal(terminal);
    toolStarted.promise.then(() => finish(resolve), error => finish(reject, error));
  });
}

async function createP22GitRouterFixture(t, { onStubbornWrite, modelFactory }) {
  const [{ EventEmitter }, { MockLanguageModelV3, simulateReadableStream }, { AgentLoop },
    { resolveDefaultMaxOutputTokens }, { Store }, { Snapshots }, { GitCheckpoints },
    { PermissionGate }, { NativeAdapter }, { HarnessRegistry }] = await Promise.all([
    import('node:events'),
    import('ai/test'),
    import('../src/runtime/agent-loop.ts'),
    import('../src/runtime/models.ts'),
    import('../src/storage/db.ts'),
    import('../src/storage/snapshots.ts'),
    import('../src/storage/git-checkpoints.ts'),
    import('../src/runtime/permission-gate.ts'),
    import('../src/runtime/harnesses/native-adapter.ts'),
    import('../src/runtime/harnesses/registry.ts'),
  ]);
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-p22-router-')));
  const data = join(home, 'data');
  const repo = join(home, 'repo');
  mkdirSync(repo, { recursive: true });
  mkdirSync(data, { recursive: true });
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
  const gitRun = (...args) => execFileSync('git', args, { cwd: repo, env: gitEnv, stdio: 'pipe' });
  gitRun('init');
  gitRun('config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'note.txt'), '原始正文\n', 'utf8');
  gitRun('add', 'note.txt');
  gitRun('commit', '-m', '初始提交');

  const store = new Store(data);
  const snapshots = new Snapshots(store, data);
  const checkpoints = new GitCheckpoints(store, data);
  const gate = new PermissionGate(store);
  const workspace = store.createWorkspace({ name: 'P2-2 仓库', kind: 'coding', rootPath: repo });
  const session = store.createSession({ workspaceId: workspace.id, title: '迟到写入会话', permissionMode: 'workspace' });
  const sessionReadOnly = store.createSession({ workspaceId: workspace.id, title: '只读并行会话', permissionMode: 'workspace' });
  const sessionWriter2 = store.createSession({ workspaceId: workspace.id, title: '后续写入会话', permissionMode: 'workspace' });
  const provider = store.saveProvider({
    name: 'Mock Provider', apiType: 'openai-compatible', baseUrl: 'http://127.0.0.1',
    apiKey: 'test', models: ['mock-model', 'mock-title-model'], isDefault: true,
  }, createKeychain());

  const events = [];
  const emitter = new EventEmitter();
  const publish = (type, payload) => {
    events.push({ type, data: payload });
    emitter.emit(type, payload);
    if (type === 'turn_completed' || type === 'turn_error') emitter.emit('terminal', { type, data: payload });
  };
  let currentTurnId = '';
  const model = modelFactory({ MockLanguageModelV3, simulateReadableStream });
  // 首条消息会并发启动后台标题生成；它必须走独立模型，不能消费主对话模型按调用次数推进的测试脚本。
  const titleModel = new MockLanguageModelV3({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: 'text-start', id: 'title' },
          { type: 'text-delta', id: 'title', delta: '迟到写入回归' },
          { type: 'text-end', id: 'title' },
          p22FinishChunk('stop'),
        ],
      }),
    }),
  });
  const utilitySelection = { id: 'mock-title-model', provider: { ...provider, apiKey: 'test' } };
  const models = {
    select: () => ({ id: 'mock-model', provider: { ...provider, apiKey: 'test' } }),
    contextWindow: () => 128_000,
    maxOutputTokens: selection => resolveDefaultMaxOutputTokens(selection),
    utility: () => utilitySelection,
    resolveUtility: () => ({ selection: utilitySelection, availability: 'ready', detail: '已配置' }),
    connect: selection => selection.id === 'mock-title-model' ? titleModel : model,
  };
  const mcp = {
    listPublicServers: () => [],
    fastshProviders: () => [],
    fastshConnectionErrors: () => [],
    releaseFastshTurn: () => {},
    upsertAndMaybeTest: () => assert.fail('不应更新 MCP'),
    tools: async () => [{
      name: 'mcp__mock__stubborn_write_tool',
      description: '忽略取消信号并迟到落盘或失败的模拟写工具',
      inputSchema: { type: 'object' },
      riskLevel: 'L1',
      target: 'note.txt',
      execute: async () => onStubbornWrite({ snapshots, session, repo, turnId: currentTurnId }),
    }],
  };
  const loop = new AgentLoop(store, snapshots, models, publish, mcp, undefined, undefined, gate);
  loop.cleanupGraceMs = 30;
  const native = new NativeAdapter(loop, store, models);
  const registry = new HarnessRegistry([native], id => store.harnessConfig(id) ?? {});
  const router = new SessionRouter({ store, native, registry, checkpoints, snapshots, gate, publish });

  const waitForTurnTerminal = (sessionId, turnId, timeoutMs = 4000) => new Promise((resolve, reject) => {
    const existing = events.find(e => (e.type === 'turn_completed' || e.type === 'turn_error') &&
      e.data?.sessionId === sessionId && e.data?.turnId === turnId);
    if (existing) { resolve(existing); return; }
    const timer = setTimeout(() => {
      emitter.off('terminal', onTerminal);
      reject(new Error(`等待轮次结束超时: ${sessionId}/${turnId}`));
    }, timeoutMs);
    const onTerminal = event => {
      if (event.data?.sessionId !== sessionId || event.data?.turnId !== turnId) return;
      clearTimeout(timer);
      emitter.off('terminal', onTerminal);
      resolve(event);
    };
    emitter.on('terminal', onTerminal);
  });

  t.after(async () => {
    await router.close?.();
    await loop.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });

  return {
    home, data, repo, store, snapshots, checkpoints, router, loop,
    session, sessionReadOnly, sessionWriter2, events, emitter,
    setCurrentTurnId: id => { currentTurnId = id; },
    waitForTurnTerminal,
  };
}

function p22ToolCallChunk(toolCallId, toolName) {
  return { type: 'tool-call', toolCallId, toolName, input: '{}' };
}

function p22FinishChunk(unified) {
  return {
    type: 'finish',
    finishReason: { unified, raw: unified },
    usage: { inputTokens: { total: 10 }, outputTokens: { total: 5 } },
  };
}

function p22TextChunk(simulateReadableStream, text = '完成') {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'text-start', id: 't1' },
        { type: 'text-delta', id: 't1', delta: text },
        { type: 'text-end', id: 't1' },
        p22FinishChunk('stop'),
      ],
    }),
  };
}

async function startWhenWorkspaceUnlocked(router, sessionId, input, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return router.start(sessionId, input);
    } catch (error) {
      if (error?.code !== 40301 || Date.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
}

test('P2-2：迟到写工具成功后在解锁前完成检查点结算与跟踪清理，只读任务不占写锁且可撤销', { timeout: 30_000 }, async t => {
  const toolStarted = Promise.withResolvers();
  const releaseTool = Promise.withResolvers();
  const timeline = [];
  let writer2Entered = false;
  let stepIndex = 0;
  const fixture = await createP22GitRouterFixture(t, {
    modelFactory: ({ MockLanguageModelV3, simulateReadableStream }) => new MockLanguageModelV3({
      doStream: async options => {
        const promptText = JSON.stringify(options.prompt ?? []);
        if (promptText.includes('后续写入验证')) {
          writer2Entered = true;
          timeline.push('writer2_entered');
          return p22TextChunk(simulateReadableStream, '后续写入完成');
        }
        if (promptText.includes('只读并行检查')) {
          return p22TextChunk(simulateReadableStream, '只读完成');
        }
        stepIndex += 1;
        if (stepIndex === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [p22ToolCallChunk('c-late-ok', 'mcp__mock__stubborn_write_tool'), p22FinishChunk('tool-calls')],
            }),
          };
        }
        return p22TextChunk(simulateReadableStream);
      },
    }),
    onStubbornWrite: async ({ snapshots, session, repo, turnId }) => {
      toolStarted.resolve();
      await releaseTool.promise;
      snapshots.write(session.id, turnId, repo, 'note.txt', '迟到写入内容\n');
      return { content: [{ type: 'text', text: '迟到写入已完成' }] };
    },
  });
  const { store, snapshots, checkpoints, router, session, sessionReadOnly, sessionWriter2,
    events, emitter, repo, setCurrentTurnId, waitForTurnTerminal } = fixture;
  emitter.on('checkpoint_created', data => {
    if (data.sessionId === session.id) timeline.push('checkpoint_settled');
  });

  const first = router.start(session.id, { content: '触发顽固写工具' });
  setCurrentTurnId(first.turnId);
  await first.ready;
  await waitForP22ToolStart(fixture, toolStarted, first.turnId);

  assert.equal(await router.abort(session.id, first.turnId), true);
  const firstTerminal = await waitForTurnTerminal(session.id, first.turnId, 2000);
  assert.equal(firstTerminal.type, 'turn_completed');
  assert.equal(firstTerminal.data.finishReason, 'aborted');
  assert.equal(snapshots.checkpointPaths.has(first.turnId), true, '迟到写工具未退出前必须保留跟踪');

  // 写工具尚未退出时，同工作区只读任务不得被写锁阻塞
  const ro = router.start(sessionReadOnly.id, { content: '只读并行检查' }, undefined, undefined, undefined, { forceReadOnly: true });
  await ro.ready;
  const roTerminal = await waitForTurnTerminal(sessionReadOnly.id, ro.turnId, 3000);
  assert.equal(roTerminal.type, 'turn_completed');
  assert.equal(roTerminal.data.finishReason, 'stop');

  // 同工作区后续写任务必须被工作区互斥锁拒绝（未释放前绝不进入冲突写入）
  assert.throws(
    () => router.start(sessionWriter2.id, { content: '后续写入验证' }),
    err => err?.code === 40301,
    '写工具未退出前不得释放工作区写锁给冲突写轮次',
  );
  assert.equal(writer2Entered, false);

  // 释放迟到写工具退出：应在解锁（writer2 可被受理）之前完成检查点结算与跟踪清理
  releaseTool.resolve();
  const writer2 = await startWhenWorkspaceUnlocked(router, sessionWriter2.id, { content: '后续写入验证' });
  assert.equal(snapshots.checkpointPaths.has(first.turnId), false, '解锁瞬间必须已完成 checkpointPaths 跟踪清理');
  assert.ok(store.turnCheckpoint(session.id, first.turnId)?.afterTree, '解锁瞬间必须已完成检查点结算');
  await writer2.ready;
  const w2Terminal = await waitForTurnTerminal(sessionWriter2.id, writer2.turnId, 4000);
  assert.equal(w2Terminal.type, 'turn_completed');
  assert.deepEqual(timeline, ['checkpoint_settled', 'writer2_entered'], '解锁前必须已完成检查点结算');

  const cp = store.turnCheckpoint(session.id, first.turnId);
  assert.ok(cp?.afterTree, '迟到写入结算后应生成包含 afterTree 的完整检查点');
  const pendingJournal = store.all(
    "SELECT id FROM file_writes WHERE session_id=? AND turn_id=? AND source='checkpoint' AND snapshot_json IS NOT NULL",
    session.id, first.turnId,
  );
  assert.equal(pendingJournal.length, 0, '迟到结算后不得残留未结算的 checkpoint 备份记录');
  const firstTerminals = events.filter(e =>
    (e.type === 'turn_completed' || e.type === 'turn_error') && e.data?.turnId === first.turnId);
  assert.equal(firstTerminals.length, 1, '绝不得为旧轮次补发额外终态');

  // 核实迟到写入生成的检查点可精确撤销回原始正文
  assert.equal(readFileSync(join(repo, 'note.txt'), 'utf8'), '迟到写入内容\n');
  await checkpoints.revertTurn(session.id, first.turnId, false);
  assert.equal(readFileSync(join(repo, 'note.txt'), 'utf8'), '原始正文\n');
});

test('P2-2：迟到写工具拒绝退出后清理空检查点与跟踪并安全解锁', { timeout: 30_000 }, async t => {
  const toolStarted = Promise.withResolvers();
  const releaseTool = Promise.withResolvers();
  let writer2Entered = false;
  let stepIndex = 0;
  const fixture = await createP22GitRouterFixture(t, {
    modelFactory: ({ MockLanguageModelV3, simulateReadableStream }) => new MockLanguageModelV3({
      doStream: async options => {
        if (JSON.stringify(options.prompt ?? []).includes('拒绝后续写')) {
          writer2Entered = true;
          return p22TextChunk(simulateReadableStream, '后续完成');
        }
        stepIndex += 1;
        if (stepIndex === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [p22ToolCallChunk('c-late-fail', 'mcp__mock__stubborn_write_tool'), p22FinishChunk('tool-calls')],
            }),
          };
        }
        return p22TextChunk(simulateReadableStream);
      },
    }),
    onStubbornWrite: async () => {
      toolStarted.resolve();
      await releaseTool.promise;
      throw new Error('模拟迟到失败');
    },
  });
  const { store, snapshots, router, session, sessionWriter2, events, setCurrentTurnId, waitForTurnTerminal } = fixture;
  const first = router.start(session.id, { content: '触发会失败的写工具' });
  setCurrentTurnId(first.turnId);
  await first.ready;
  await waitForP22ToolStart(fixture, toolStarted, first.turnId);
  await router.abort(session.id, first.turnId);
  const firstTerminal = await waitForTurnTerminal(session.id, first.turnId, 2000);
  assert.equal(firstTerminal.data.finishReason, 'aborted');

  assert.throws(
    () => router.start(sessionWriter2.id, { content: '拒绝后续写' }),
    err => err?.code === 40301,
  );
  assert.equal(writer2Entered, false);

  releaseTool.resolve();
  const writer2 = await startWhenWorkspaceUnlocked(router, sessionWriter2.id, { content: '拒绝后续写' });
  assert.equal(snapshots.checkpointPaths.has(first.turnId), false, '解锁瞬间必须已完成跟踪清理');
  assert.equal(store.turnCheckpoint(session.id, first.turnId), undefined, '无变更的 before 检查点应被清理');
  await writer2.ready;
  const w2Terminal = await waitForTurnTerminal(sessionWriter2.id, writer2.turnId, 4000);
  assert.equal(w2Terminal.type, 'turn_completed');
  assert.equal(events.filter(e =>
    (e.type === 'turn_completed' || e.type === 'turn_error') && e.data?.turnId === first.turnId).length, 1);
});

test('P2-2：迟到结算写库双失败仍清理跟踪并解锁；重启 recover 不覆盖用户后续编辑', { timeout: 30_000 }, async t => {
  const toolStarted = Promise.withResolvers();
  const releaseTool = Promise.withResolvers();
  let stepIndex = 0;
  const fixture = await createP22GitRouterFixture(t, {
    modelFactory: ({ MockLanguageModelV3, simulateReadableStream }) => new MockLanguageModelV3({
      doStream: async options => {
        if (JSON.stringify(options.prompt ?? []).includes('故障后续写')) {
          return p22TextChunk(simulateReadableStream, '故障后续完成');
        }
        stepIndex += 1;
        if (stepIndex === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [p22ToolCallChunk('c-late-dbfail', 'mcp__mock__stubborn_write_tool'), p22FinishChunk('tool-calls')],
            }),
          };
        }
        return p22TextChunk(simulateReadableStream);
      },
    }),
    onStubbornWrite: async ({ snapshots, session, repo, turnId }) => {
      toolStarted.resolve();
      await releaseTool.promise;
      snapshots.write(session.id, turnId, repo, 'note.txt', '迟到已落盘内容\n');
      return { content: [{ type: 'text', text: '已落盘' }] };
    },
  });
  const { data, repo, snapshots, checkpoints, router, session, sessionWriter2, events,
    setCurrentTurnId, waitForTurnTerminal } = fixture;

  // 仅对迟到轮次注入结算双失败：captureAfter 失败 + settleCheckpoint 写库失败（保留原始 file_writes 恢复记录）
  const origCaptureAfter = checkpoints.captureAfter.bind(checkpoints);
  let captureFailedOnce = false;
  checkpoints.captureAfter = async (...args) => {
    if (!captureFailedOnce) {
      captureFailedOnce = true;
      throw new Error('模拟检查点写库失败');
    }
    return origCaptureAfter(...args);
  };
  const origSettle = snapshots.settleCheckpoint.bind(snapshots);
  let settleFailedOnce = false;
  snapshots.settleCheckpoint = (sid, tid, completed) => {
    if (!settleFailedOnce) {
      settleFailedOnce = true;
      throw new Error('模拟结算写库失败');
    }
    return origSettle(sid, tid, completed);
  };

  const first = router.start(session.id, { content: '触发结算故障写工具' });
  setCurrentTurnId(first.turnId);
  await first.ready;
  await waitForP22ToolStart(fixture, toolStarted, first.turnId);
  await router.abort(session.id, first.turnId);
  const firstTerminal = await waitForTurnTerminal(session.id, first.turnId, 2000);
  assert.equal(firstTerminal.data.finishReason, 'aborted');

  assert.throws(
    () => router.start(sessionWriter2.id, { content: '故障后续写' }),
    err => err?.code === 40301,
  );
  releaseTool.resolve();
  const writer2 = await startWhenWorkspaceUnlocked(router, sessionWriter2.id, { content: '故障后续写' });
  assert.equal(snapshots.checkpointPaths.has(first.turnId), false, '即使结算失败解锁前也必须清理跟踪');
  await writer2.ready;
  const w2Terminal = await waitForTurnTerminal(sessionWriter2.id, writer2.turnId, 4000);
  assert.equal(w2Terminal.type, 'turn_completed', '结算失败不得阻塞工作区锁释放');
  assert.equal(events.filter(e =>
    (e.type === 'turn_completed' || e.type === 'turn_error') && e.data?.turnId === first.turnId).length, 1);

  // 用户在重启前主动编辑文件，重启 recover() 不得覆盖用户后续编辑，回滚应报冲突
  writeFileSync(join(repo, 'note.txt'), '用户后续编辑\n', 'utf8');
  const { Store } = await import('../src/storage/db.ts');
  const { Snapshots } = await import('../src/storage/snapshots.ts');
  const reopened = new Store(data);
  try {
    const recovered = new Snapshots(reopened, data);
    recovered.recover();
    assert.equal(readFileSync(join(repo, 'note.txt'), 'utf8'), '用户后续编辑\n');
    const list = recovered.list(session.id);
    assert.equal(list.length, 1, '重启 recover() 应将保留的 checkpoint 日志恢复为普通快照');
    assert.throws(() => recovered.revert(list[0].id, false), err => err?.code === 40901, '回滚不得覆盖用户后续编辑');
    assert.equal(readFileSync(join(repo, 'note.txt'), 'utf8'), '用户后续编辑\n');
  } finally {
    reopened.close();
  }
});
