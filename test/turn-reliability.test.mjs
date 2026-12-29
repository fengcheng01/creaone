import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { evaluateTurnSettlement, isSideEffectToolName } from '../src/runtime/harnesses/turn-outcome.ts';
import { RuntimeDiagnosticsStore } from '../src/runtime/runtime-diagnostics.ts';
import { startRuntime } from '../src/runtime/server.ts';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { ApiError, classifyTurnError } from '../src/shared/errors.ts';

test('evaluateTurnSettlement 正确裁决空终态、结果未知、工具型任务、后台任务与副作用保护', () => {
  // 1. 空 success + num_turns=0 => 确认零执行，标 failed，允许一次自动重试
  const zero = evaluateTurnSettlement({
    hasUserTask: true,
    dispatched: true,
    cancelled: false,
    delivered: false,
    effectiveTextLength: 0,
    effectiveReasoningLength: 0,
    toolCallCount: 0,
    toolResultCount: 0,
    sideEffectToolCount: 0,
    activeBackgroundTaskCount: 0,
    adapterOutcome: { numTurns: 0, subtype: 'success', isError: false },
  });
  assert.equal(zero.lifecycle, 'failed');
  assert.equal(zero.errorCategory, 'empty_result');
  assert.equal(zero.confirmedZeroExecution, true);
  assert.equal(zero.canAutoRetry, true);

  // 1b. P1-1：请求已派发、连接中断且未收到开始确认 => 绝不判定零执行，禁止自动重试
  const dispatchedDrop = evaluateTurnSettlement({
    hasUserTask: true,
    dispatched: true,
    cancelled: false,
    delivered: false,
    effectiveTextLength: 0,
    effectiveReasoningLength: 0,
    toolCallCount: 0,
    toolResultCount: 0,
    sideEffectToolCount: 0,
    activeBackgroundTaskCount: 0,
    adapterError: new ApiError(50001, 'socket hang up'),
  });
  assert.equal(dispatchedDrop.lifecycle, 'outcome_unknown');
  assert.equal(dispatchedDrop.confirmedZeroExecution, false);
  assert.equal(dispatchedDrop.canAutoRetry, false);
  assert.equal(dispatchedDrop.recoveryMode, 'resume_or_inspect');

  // 1c. 明确尚未派发时遇到网络错误 => 确认零执行，允许一次自动重试
  const preDispatchErr = evaluateTurnSettlement({
    hasUserTask: true,
    dispatched: false,
    cancelled: false,
    delivered: false,
    effectiveTextLength: 0,
    effectiveReasoningLength: 0,
    toolCallCount: 0,
    toolResultCount: 0,
    sideEffectToolCount: 0,
    activeBackgroundTaskCount: 0,
    adapterError: new ApiError(50001, 'ECONNREFUSED fetch failed'),
  });
  assert.equal(preDispatchErr.lifecycle, 'failed');
  assert.equal(preDispatchErr.confirmedZeroExecution, true);
  assert.equal(preDispatchErr.canAutoRetry, true);

  // 2. 已确认开始（如收到 message_start/思考）但终态零正文零工具 => 结果未知，禁止自动重试
  const startedEmpty = evaluateTurnSettlement({
    hasUserTask: true,
    cancelled: false,
    delivered: true,
    effectiveTextLength: 0,
    effectiveReasoningLength: 12,
    toolCallCount: 0,
    toolResultCount: 0,
    sideEffectToolCount: 0,
    activeBackgroundTaskCount: 0,
  });
  assert.equal(startedEmpty.lifecycle, 'outcome_unknown');
  assert.equal(startedEmpty.recoveryMode, 'resume_or_inspect');
  assert.equal(startedEmpty.canAutoRetry, false);

  // 2b. P1-2：两个工具调用只返回一个结果，即便已有前言正文也不能判 completed
  const partialToolsWithIntro = evaluateTurnSettlement({
    hasUserTask: true,
    dispatched: true,
    cancelled: false,
    delivered: true,
    effectiveTextLength: 10,
    effectiveReasoningLength: 0,
    toolCallCount: 2,
    toolResultCount: 1,
    sideEffectToolCount: 1,
    unsettledToolCallIds: ['call-2'],
    hasFinalTextAfterLastTool: false,
    activeBackgroundTaskCount: 0,
  });
  assert.equal(partialToolsWithIntro.lifecycle, 'outcome_unknown');
  assert.equal(partialToolsWithIntro.canAutoRetry, false);
  assert.equal(partialToolsWithIntro.recoveryMode, 'resume_or_inspect');

  // 2c. P1-2：工具失败或取消且无后续说明 => 不得判 completed
  const failedToolNoReply = evaluateTurnSettlement({
    hasUserTask: true,
    dispatched: true,
    cancelled: false,
    delivered: true,
    effectiveTextLength: 6,
    effectiveReasoningLength: 0,
    toolCallCount: 1,
    toolResultCount: 1,
    sideEffectToolCount: 1,
    failedToolCallIds: ['call-1'],
    hasFinalTextAfterLastTool: false,
    activeBackgroundTaskCount: 0,
  });
  assert.equal(failedToolNoReply.lifecycle, 'failed');
  assert.equal(failedToolNoReply.canAutoRetry, false);

  const cancelledToolNoReply = evaluateTurnSettlement({
    hasUserTask: true,
    dispatched: true,
    cancelled: false,
    delivered: true,
    effectiveTextLength: 6,
    effectiveReasoningLength: 0,
    toolCallCount: 1,
    toolResultCount: 1,
    sideEffectToolCount: 1,
    cancelledToolCallIds: ['call-1'],
    hasFinalTextAfterLastTool: false,
    activeBackgroundTaskCount: 0,
  });
  assert.equal(cancelledToolNoReply.lifecycle, 'failed');
  assert.equal(cancelledToolNoReply.canAutoRetry, false);

  // 工具失败后模型给出了后续最终说明 => 合法 completed
  const failedToolWithResolution = evaluateTurnSettlement({
    hasUserTask: true,
    dispatched: true,
    cancelled: false,
    delivered: true,
    effectiveTextLength: 20,
    effectiveReasoningLength: 0,
    toolCallCount: 1,
    toolResultCount: 1,
    sideEffectToolCount: 1,
    failedToolCallIds: ['call-1'],
    hasFinalTextAfterLastTool: true,
    activeBackgroundTaskCount: 0,
  });
  assert.equal(failedToolWithResolution.lifecycle, 'completed');

  // 3. 合法纯工具型任务（有调用且有结果）=> completed
  const toolOnly = evaluateTurnSettlement({
    hasUserTask: true,
    cancelled: false,
    delivered: true,
    effectiveTextLength: 0,
    effectiveReasoningLength: 0,
    toolCallCount: 2,
    toolResultCount: 2,
    sideEffectToolCount: 1,
    activeBackgroundTaskCount: 0,
  });
  assert.equal(toolOnly.lifecycle, 'completed');
  assert.equal(toolOnly.finishReason, 'stop');

  // 4. 活跃后台任务 => completed（不误终止后台工作）
  const bgActive = evaluateTurnSettlement({
    hasUserTask: true,
    cancelled: false,
    delivered: true,
    effectiveTextLength: 0,
    effectiveReasoningLength: 0,
    toolCallCount: 0,
    toolResultCount: 0,
    sideEffectToolCount: 0,
    activeBackgroundTaskCount: 1,
  });
  assert.equal(bgActive.lifecycle, 'completed');

  // 5. 有工具调用无结果即结束 => outcome_unknown，严禁自动重放
  const unsettledTool = evaluateTurnSettlement({
    hasUserTask: true,
    cancelled: false,
    delivered: true,
    effectiveTextLength: 0,
    effectiveReasoningLength: 0,
    toolCallCount: 1,
    toolResultCount: 0,
    sideEffectToolCount: 1,
    activeBackgroundTaskCount: 0,
  });
  assert.equal(unsettledTool.lifecycle, 'outcome_unknown');
  assert.equal(unsettledTool.sideEffectsObserved, true);
  assert.equal(unsettledTool.canAutoRetry, false);

  // 6. 副作用执行后遇到网络中断 => outcome_unknown，禁止自动重放
  const errAfterSideEffect = evaluateTurnSettlement({
    hasUserTask: true,
    cancelled: false,
    delivered: true,
    effectiveTextLength: 0,
    effectiveReasoningLength: 0,
    toolCallCount: 1,
    toolResultCount: 1,
    sideEffectToolCount: 1,
    activeBackgroundTaskCount: 0,
    adapterError: new ApiError(50001, 'socket hang up'),
  });
  assert.equal(errAfterSideEffect.lifecycle, 'outcome_unknown');
  assert.equal(errAfterSideEffect.recoveryMode, 'resume_or_inspect');
  assert.equal(errAfterSideEffect.canAutoRetry, false);

  // 7. 认证/额度错误即使零执行也绝不自动重试
  const authErr = evaluateTurnSettlement({
    hasUserTask: true,
    cancelled: false,
    delivered: false,
    effectiveTextLength: 0,
    effectiveReasoningLength: 0,
    toolCallCount: 0,
    toolResultCount: 0,
    sideEffectToolCount: 0,
    activeBackgroundTaskCount: 0,
    adapterError: new ApiError(40100, 'invalid api key'),
  });
  assert.equal(authErr.lifecycle, 'failed');
  assert.equal(authErr.errorCategory, 'auth');
  assert.equal(authErr.canAutoRetry, false);

  // 8. 用户取消 => cancelled
  const cancelled = evaluateTurnSettlement({
    hasUserTask: true,
    cancelled: true,
    delivered: true,
    effectiveTextLength: 0,
    effectiveReasoningLength: 0,
    toolCallCount: 1,
    toolResultCount: 0,
    sideEffectToolCount: 1,
    activeBackgroundTaskCount: 0,
  });
  assert.equal(cancelled.lifecycle, 'cancelled');
  assert.equal(cancelled.finishReason, 'aborted');
  assert.equal(cancelled.canAutoRetry, false);
});

test('isSideEffectToolName 区分只读与可能产生副作用的工具', () => {
  assert.equal(isSideEffectToolName('Read'), false);
  assert.equal(isSideEffectToolName('Glob'), false);
  assert.equal(isSideEffectToolName('Grep'), false);
  assert.equal(isSideEffectToolName('LS'), false);
  assert.equal(isSideEffectToolName('Write'), true);
  assert.equal(isSideEffectToolName('Edit'), true);
  assert.equal(isSideEffectToolName('Bash'), true);
  assert.equal(isSideEffectToolName('run_shell'), true);
  assert.equal(isSideEffectToolName('apply_patch'), true);
  assert.equal(isSideEffectToolName('desktop_act'), true);
});

test('classifyTurnError 区分认证/额度/网络/模型/API/进程/上下文/空终态', () => {
  assert.equal(classifyTurnError(new ApiError(40100, 'Unauthorized')).category, 'auth');
  assert.equal(classifyTurnError(new ApiError(42901, 'rate limit exceeded')).category, 'rate_limited');
  assert.equal(classifyTurnError(new Error('Your credit balance is too low')).category, 'insufficient_balance');
  assert.equal(classifyTurnError(new Error('task_budget_exhausted')).category, 'budget_exhausted');
  assert.equal(classifyTurnError(new Error('ECONNRESET fetch failed')).category, 'network');
  assert.equal(classifyTurnError(new Error('model not found: foo')).category, 'model');
  assert.equal(classifyTurnError(new Error('spawn ENOEXEC')).category, 'process');
  assert.equal(classifyTurnError(new Error('context length exceeded')).category, 'context_overflow');
  assert.equal(classifyTurnError(new Error('Claude Code empty result num_turns=0')).category, 'empty_result');
});

test('RuntimeDiagnosticsStore 强制脱敏、容量轮转、14 天保留与导出', () => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-diag-'));
  try {
    const store = new RuntimeDiagnosticsStore({ dataDir: dir, maxBytes: 400 });
    store.recordTurn({
      sessionId: 's1',
      turnId: 't1',
      attempt: 1,
      harnessId: 'claude-code',
      engineVersion: '2.1.358',
      lifecyclePhase: 'failed',
      confirmedStarted: false,
      effectiveTextLength: 0,
      effectiveReasoningLength: 0,
      toolCallCount: 0,
      toolResultCount: 0,
      sideEffectToolCount: 0,
      activeBackgroundTaskCount: 0,
      eventCounts: { system: 1, result: 1 },
      subtype: 'success',
      numTurns: 0,
      errorCategory: 'empty_result',
      errorSummary: 'Authorization: Bearer sk-1234567890abcdef failed',
      snapshotFilled: false,
      resultFallbackUsed: false,
      lateEventsDropped: 0,
      autoRetried: true,
      settlementReason: 'empty_success_num_turns_0',
    });
    // 写入足够多的记录以触发 400B 轮转
    store.recordHarnessUpdate({
      harnessId: 'claude-code',
      action: 'upgrade',
      channel: 'npm',
      detectedPath: '/Users/demo/.npm-global/bin/claude',
      fromVersion: '2.1.332',
      targetVersion: '2.1.358',
      binaryValid: false,
      binaryFormat: 'placeholder',
      rolledBack: true,
      succeeded: false,
      failureStage: 'binary_verify',
      errorSummary: 'api_key=sk-secret-value-should-be-redacted',
    });

    const report = store.exportReport({ appVersion: '2.0.10' });
    assert.equal(report.retentionDays, 14);
    assert.equal(report.turns.length, 1);
    assert.equal(report.harnessUpdates.length, 1);
    const serialized = JSON.stringify(report);
    assert.doesNotMatch(serialized, /sk-1234567890abcdef|sk-secret-value-should-be-redacted/u);
    assert.match(serialized, /\[已隐藏\]/u);

    // 验证过期记录被过滤（15 天前）
    const diagFile = join(dir, 'diagnostics', 'runtime-diagnostics.jsonl');
    const expired = {
      kind: 'turn',
      record: {
        ...report.turns[0],
        diagnosticId: 'expired-id',
        recordedAt: new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString(),
      },
    };
    writeFileSync(diagFile, readFileSync(diagFile, 'utf8') + JSON.stringify(expired) + '\n');
    const filtered = store.exportReport();
    assert.ok(!filtered.turns.some(item => item.diagnosticId === 'expired-id'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SessionRouter 端到端：空 success 有限自动重试 1 次、副作用与未知结果严禁重放、持久化与诊断导出一致', { timeout: 30_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-turn-reliability-e2e-'));
  let mode = 'retry-then-ok';
  let calls = 0;
  let lateEmit;
  const fake = {
    id: 'claude-code',
    name: 'Claude Code',
    capabilities: {
      canBeMaster: true, canInjectMcp: false, supportsResume: true, supportsApprovals: true,
      supportsStreaming: true, supportsOfficeAndBrowser: false, supportsSteering: false,
    },
    async probe() {
      return { id: 'claude-code', name: 'Claude Code', version: '2.1.358', available: true, authenticated: true };
    },
    async run(_request, callbacks) {
      calls += 1;
      if (mode === 'retry-then-ok') {
        if (calls === 1) {
          callbacks.reportOutcome?.({
            confirmedStarted: false, engineConfirmedZeroExecution: true, numTurns: 0, subtype: 'success', isError: false, effectiveTextLength: 0,
          });
          // 模拟第 1 次 attempt 的迟到事件：必须在退出时被 attempt 隔离闸门丢弃，绝不污染第 2 次 attempt
          setTimeout(() => callbacks.emit('text_delta', { delta: '旧attempt迟到文本' }), 5);
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 25));
        callbacks.delivered?.();
        callbacks.bind('s-ok');
        callbacks.emit('text_delta', { delta: '重试后成功回复' });
        lateEmit = () => callbacks.emit('text_delta', { delta: '迟到垃圾文本' });
        callbacks.reportOutcome?.({
          confirmedStarted: true, numTurns: 1, subtype: 'success', isError: false, effectiveTextLength: 7,
        });
        return;
      }
      if (mode === 'dispatched-drop-no-confirm') {
        throw new ApiError(50001, 'socket hang up');
      }
      if (mode === 'always-empty') {
        callbacks.reportOutcome?.({
          confirmedStarted: false, numTurns: 0, subtype: 'success', isError: false, effectiveTextLength: 0,
        });
        return;
      }
      if (mode === 'side-effect-then-drop') {
        callbacks.delivered?.();
        callbacks.bind('s-side');
        callbacks.emit('tool_call', { callId: 'w1', toolName: 'Write', args: { file_path: 'a.txt' }, riskLevel: 'L2' });
        callbacks.emit('tool_result', { callId: 'w1', toolName: 'Write', ok: true, summary: '完成', output: 'ok', durationMs: 5 });
        throw new ApiError(50001, 'socket hang up');
      }
      if (mode === 'delivered-empty') {
        callbacks.delivered?.();
        callbacks.bind('s-empty');
        return;
      }
      if (mode === 'auth-fail') {
        throw new ApiError(40100, 'invalid api key sk-never-leak-123456');
      }
    },
  };
  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [fake] });
  t.after(async () => { await runtime.close(); rmSync(home, { recursive: true, force: true }); });
  const { baseUrl, token } = runtime.config;
  const api = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  })).json();
  const waitTerminal = async (sessionId, turnId) => {
    for (let i = 0; i < 200; i++) {
      const { data } = await api(`/sessions/${sessionId}/events`);
      const found = data.find(event => event.payload?.turnId === turnId && ['turn_completed', 'turn_error'].includes(event.type));
      if (found) return { terminal: found, events: data };
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('等待终态超时');
  };

  await api('/harnesses/claude-code/config', 'PATCH', { executablePath: process.execPath });

  // 1. 第 1 次空 num_turns=0，自动重试 1 次后成功；且迟到文本不污染历史
  mode = 'retry-then-ok'; calls = 0;
  const s1 = (await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID })).data;
  const r1 = await api(`/sessions/${s1.id}/messages`, 'POST', { content: '测试重试', harnessId: 'claude-code' });
  const w1 = await waitTerminal(s1.id, r1.data.turnId);
  assert.equal(w1.terminal.type, 'turn_completed');
  assert.equal(calls, 2);
  lateEmit?.();
  const h1 = (await api(`/sessions/${s1.id}/history?compact=1`)).data.events;
  assert.equal(h1.filter(e => e.type === 'user_message').length, 1);
  const assistantMsg = h1.find(e => e.type === 'assistant_message');
  assert.equal(assistantMsg.payload.content, '重试后成功回复');
  assert.doesNotMatch(assistantMsg.payload.content, /旧attempt迟到文本|迟到垃圾文本/u);

  // 2. 连续 2 次均空 num_turns=0 => 最多重试 1 次，最终落库 turn_error，compact 历史/活动/任务历史均保持失败
  mode = 'always-empty'; calls = 0;
  const s2 = (await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID })).data;
  const r2 = await api(`/sessions/${s2.id}/messages`, 'POST', { content: '持续空返回', harnessId: 'claude-code' });
  const w2 = await waitTerminal(s2.id, r2.data.turnId);
  assert.equal(w2.terminal.type, 'turn_error');
  assert.equal(calls, 2);
  assert.equal(w2.terminal.payload.errorCategory, 'empty_result');
  assert.equal(w2.terminal.payload.confirmedZeroExecution, true);
  assert.equal(w2.terminal.payload.autoRetried, true);
  assert.ok(w2.terminal.payload.diagnosticId);
  const h2 = (await api(`/sessions/${s2.id}/history?compact=1`)).data.events;
  assert.equal(h2.find(e => e.type === 'turn_completed'), undefined);
  const err2 = h2.find(e => e.type === 'turn_error');
  assert.equal(err2.payload.errorCategory, 'empty_result');
  assert.equal(err2.payload.confirmedZeroExecution, true);
  assert.equal(err2.payload.autoRetried, true);
  const user2 = h2.find(e => e.type === 'user_message');
  assert.equal(user2.payload.harnessId, 'claude-code');
  const act2 = (await api('/activity')).data.find(item => item.sessionId === s2.id);
  assert.equal(act2.status, 'failed');
  const th2 = (await api('/activity/history?range=24h')).data.records.find(item => item.sessionId === s2.id);
  assert.equal(th2.status, 'failed');

  // 3. 副作用工具后断流 => 禁止自动重放（calls === 1），标记 outcome_unknown
  mode = 'side-effect-then-drop'; calls = 0;
  const s3 = (await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID })).data;
  const r3 = await api(`/sessions/${s3.id}/messages`, 'POST', { content: '写文件后断流', harnessId: 'claude-code' });
  const w3 = await waitTerminal(s3.id, r3.data.turnId);
  assert.equal(calls, 1);
  assert.equal(w3.terminal.type, 'turn_error');
  assert.equal(w3.terminal.payload.outcomeStatus, 'outcome_unknown');
  assert.equal(w3.terminal.payload.sideEffectsObserved, true);
  assert.equal(w3.terminal.payload.recoveryMode, 'resume_or_inspect');

  // 4. 已确认送达但空终态 => 禁止自动重放（calls === 1），标记 outcome_unknown
  mode = 'delivered-empty'; calls = 0;
  const s4 = (await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID })).data;
  const r4 = await api(`/sessions/${s4.id}/messages`, 'POST', { content: '送达后空结束', harnessId: 'claude-code' });
  const w4 = await waitTerminal(s4.id, r4.data.turnId);
  assert.equal(calls, 1);
  assert.equal(w4.terminal.type, 'turn_error');
  assert.equal(w4.terminal.payload.outcomeStatus, 'outcome_unknown');

  // 5. 鉴权失败即使零执行也禁止自动重放（calls === 1）
  mode = 'auth-fail'; calls = 0;
  const s5 = (await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID })).data;
  const r5 = await api(`/sessions/${s5.id}/messages`, 'POST', { content: '鉴权失败测试', harnessId: 'claude-code' });
  const w5 = await waitTerminal(s5.id, r5.data.turnId);
  assert.equal(calls, 1);
  assert.equal(w5.terminal.type, 'turn_error');
  assert.equal(w5.terminal.payload.errorCategory, 'auth');
  assert.equal(w5.terminal.payload.recoveryMode, 'fix_config');

  // 5b. P1-1：已派发且未收到开始确认即断流 => 严格只调用 1 次（禁止自动重放），标记 outcome_unknown
  mode = 'dispatched-drop-no-confirm'; calls = 0;
  const s5b = (await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID })).data;
  const r5b = await api(`/sessions/${s5b.id}/messages`, 'POST', { content: '派发后断流无确认', harnessId: 'claude-code' });
  const w5b = await waitTerminal(s5b.id, r5b.data.turnId);
  assert.equal(calls, 1);
  assert.equal(w5b.terminal.type, 'turn_error');
  assert.equal(w5b.terminal.payload.outcomeStatus, 'outcome_unknown');
  assert.equal(w5b.terminal.payload.confirmedZeroExecution, false);

  // 6. 验证脱敏诊断报告查询与导出端点
  const diagRes = await api('/app/diagnostics/runtime');
  assert.equal(diagRes.code, 0);
  assert.ok(Array.isArray(diagRes.data.turns) && diagRes.data.turns.length >= 5);
  assert.doesNotMatch(JSON.stringify(diagRes.data), /sk-never-leak-123456|持续空返回|测试重试/u);

  const exportResp = await fetch(baseUrl + '/app/diagnostics/runtime/export', {
    headers: { Authorization: 'Bearer ' + token },
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(exportResp.status, 200);
  assert.match(exportResp.headers.get('content-disposition') ?? '', /creaone-runtime-diagnostics\.json/u);
});
