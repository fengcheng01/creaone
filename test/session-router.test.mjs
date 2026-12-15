import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { stream } from '../scripts/verify-smoke.mjs';
import { startRuntime } from '../src/runtime/server.ts';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { handoffMaxBytes } from '../src/runtime/harnesses/handoff.ts';

test('外部引擎失败和未重新绑定的中止轮次均推进交接游标', { timeout: 30000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-router-resume-'));
  const seen = [];
  const started = Promise.withResolvers();
  const fake = {
    id: 'codex', name: 'Codex',
    async probe() { return { id: 'codex' }; },
    async run(request, callbacks) {
      seen.push({ externalId: request.externalSessionId, prefix: request.handoffPrefix });
      if (request.input.content === '失败') {
        callbacks.bind('saved');
        throw new Error('测试轮次失败');
      }
      if (request.input.content === '中止') {
        const stopped = Promise.withResolvers();
        request.signal.addEventListener('abort', stopped.resolve, { once: true });
        started.resolve();
        await stopped.promise;
      }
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
  for (const content of ['失败', '中止', '续接']) {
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
  assert.deepEqual(seen, [
    { externalId: undefined, prefix: undefined }, { externalId: 'saved', prefix: undefined }, { externalId: 'saved', prefix: undefined },
  ]);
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
      callbacks.emit('text_delta', { delta: id + ' 的答复' });
    },
  });
  let runtime;
  try {
    runtime = await startRuntime({ host: createKeychain(), home: join(home, 'data'), externalHarnesses: [fake('claude-code'), fake('codex')] });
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
    const turn = async (id, content, abort = false) => {
      const response = await raw(path + '/stream');
      const { data } = await api(path + '/messages', 'POST', { harnessId: id, content });
      assert.equal(data.accepted, true);
      for await (const frame of stream(response)) {
        if (frame.data.turnId !== data.turnId) continue;
        if (frame.type === 'turn_started') assert.equal(frame.data.harnessId, id);
        if (frame.type === 'approval_required') {
          assert.equal((await api(path + '/harness', 'POST', { harnessId: 'codex' })).code, 40301);
          if (abort) assert.equal((await api(path + '/abort', 'POST', {})).data.aborted, true);
          else assert.equal((await api('/approvals/' + frame.data.approvalId + '/resolve', 'POST', { decision: 'allow_once' })).code, 0);
        }
        if (frame.type === 'turn_error') assert.fail(frame.data.message);
        if (frame.type === 'turn_completed') return frame.data.finishReason;
      }
      assert.fail('缺少轮次结束事件');
    };
    assert.equal(await turn('claude-code', '第一问'), 'stop');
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
    assert.doesNotMatch(requests[2].systemAppend, /保留旧数据/u);
    assert.match(requests[2].handoffPrefix, /第二问/u);
    assert.doesNotMatch(requests[2].handoffPrefix, /第一问/u);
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

test('外部引擎命令按 L1/L2/L3 与护栏分级，工作区自动模式下免除 L1/L2 确认弹窗', { timeout: 30000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-router-risk-'));
  const root = join(home, 'workspace');
  mkdirSync(root);
  const approvals = [];
  const fake = {
    id: 'claude-code', name: 'Claude Code',
    async probe(config) { return { id: 'claude-code', defaultModel: config.defaultModel }; },
    async run(request, callbacks) {
      callbacks.bind('claude-risk-thread');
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
      // 3. 护栏高危命令在 full 模式下仍须逐次确认且禁止本会话放行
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
    { mode: 'full', callId: 'c-guard', riskLevel: 'L3', allowSession: false },
  ]);
});

test('手动修改会话标题锁定 title_auto=0 防止覆盖，外部引擎无内置模型时自动降级总结标题', { timeout: 20_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-router-titles-'));
  const fake = {
    id: 'codex', name: 'Codex',
    async probe() { return { id: 'codex' }; },
    async run(_req, callbacks) {
      callbacks.bind('t-title');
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
