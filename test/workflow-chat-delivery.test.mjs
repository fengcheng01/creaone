import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  deliverWorkflowChatResult,
  recoverWorkflowChatDeliveries,
  workflowChatDeliveryMaxAttempts,
} from '../src/runtime/workflow-chat-delivery.ts';
import { HandoffBuilder } from '../src/runtime/harnesses/handoff.ts';
import { Store } from '../src/storage/db.ts';

function fixture(t, options = {}) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-workflow-delivery-')));
  const store = new Store(home);
  t.after(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const session = store.createSession({ workspaceId: 'personal' });
  const run = store.createWorkflowRun({
    sessionId: session.id, workspaceId: 'personal', turnId: options.turnId ?? 'wf-turn-1', prompt: '实现需求',
    mode: 'full', status: 'completed', currentPhase: 'completed', maxRounds: 1, profileSnapshot: {},
  });
  const attemptId = options.attemptId ?? 'attempt-1';
  if (options.enqueue !== false) {
    store.transaction(() => {
      store.updateWorkflowRun(run.id, { status: 'completed', finalReportMd: '## 终审报告\n\n完成。' });
      store.enqueueWorkflowChatDelivery({
        runId: run.id, attemptId, sessionId: session.id, turnId: run.turnId,
        runRevision: store.workflowRun(run.id).revision ?? 0,
      });
    });
  }
  return { store, session, run, attemptId };
}

const renderSummary = () => '# 编排总结\n\n实现完成，审测通过。';
const assistantEvents = (store, sessionId) => store.conversationEvents(sessionId)
  .filter(event => event.type === 'assistant_message');

test('终态与待发布记录同事务保存，失败后补偿一次且按运行尝试幂等', t => {
  const { store, session, run, attemptId } = fixture(t);
  const delivery = store.workflowChatDelivery(run.id, attemptId);
  assert.equal(delivery.status, 'pending');
  assert.equal(delivery.retryCount, 0);

  // 首次生成总结失败：运行终态和待发布记录仍保留，记录脱敏错误码并累计重试次数。
  assert.equal(deliverWorkflowChatResult(store, run.id, attemptId, () => { throw new Error('/secret/token=abc'); }), false);
  const failed = store.workflowChatDelivery(run.id, attemptId);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.retryCount, 1);
  assert.equal(failed.lastErrorCode, 'summary_generation_failed');
  assert.equal(assistantEvents(store, session.id).length, 0);

  // 打开会话时补齐一次，成功后再打开不会重复写入。
  assert.equal(recoverWorkflowChatDeliveries(store, renderSummary, session.id), 1);
  const delivered = store.workflowChatDelivery(run.id, attemptId);
  assert.equal(delivered.status, 'delivered');
  assert.equal(delivered.retryCount, 1);
  assert.equal(delivered.lastErrorCode, null);
  assert.ok(delivered.deliveredAt);
  const first = assistantEvents(store, session.id);
  assert.equal(first.length, 1);
  assert.equal(first[0].payload.workflowRunId, run.id);
  assert.equal(first[0].payload.sourceKind, 'workflow');
  assert.equal(first[0].payload.runRevision, delivery.runRevision ?? store.workflowRun(run.id).revision ?? 0);
  assert.match(first[0].payload.content, /编排总结/u);
  assert.equal(recoverWorkflowChatDeliveries(store, renderSummary, session.id), 0);
  assert.equal(assistantEvents(store, session.id).length, 1);

  // 同一运行被继续后是新尝试，应能再次写入总结，同时不影响旧尝试的幂等性。
  const secondAttempt = 'attempt-2';
  store.enqueueWorkflowChatDelivery({
    runId: run.id, attemptId: secondAttempt, sessionId: session.id, turnId: run.turnId,
    runRevision: store.workflowRun(run.id).revision ?? 0,
  });
  assert.equal(deliverWorkflowChatResult(store, run.id, secondAttempt, renderSummary), true);
  assert.equal(deliverWorkflowChatResult(store, run.id, secondAttempt, renderSummary), true);
  assert.equal(assistantEvents(store, session.id).length, 2);
});

test('时间线写入失败时事务回滚，只保存脱敏错误码并在重试成功后恢复', t => {
  const { store, session, run, attemptId } = fixture(t);
  const originalAppend = store.append.bind(store);
  let failedOnce = false;
  store.append = (...args) => {
    if (!failedOnce && args[2] === 'assistant_message') {
      failedOnce = true;
      throw new Error('disk error at /Users/private/password=manual-secret');
    }
    return originalAppend(...args);
  };

  assert.equal(deliverWorkflowChatResult(store, run.id, attemptId, renderSummary), false);
  const failed = store.workflowChatDelivery(run.id, attemptId);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.retryCount, 1);
  assert.equal(failed.lastErrorCode, 'timeline_write_failed');
  assert.doesNotMatch(JSON.stringify(failed), /Users|private|password|manual-secret/u);
  // 写入助手消息失败时，同一事务里的结束事件也不能留下半条记录。
  assert.equal(store.conversationEvents(session.id).length, 0);

  store.append = originalAppend;
  assert.equal(recoverWorkflowChatDeliveries(store, renderSummary, session.id), 1);
  const events = store.conversationEvents(session.id);
  assert.equal(events.filter(event => event.type === 'assistant_message').length, 1);
  assert.equal(store.all("SELECT type FROM events WHERE session_id=? AND type='turn_completed'", session.id).length, 1);
  assert.equal(store.workflowChatDelivery(run.id, attemptId).status, 'delivered');
});

test('旧版已投递报告不会因补偿重复出现', t => {
  const { store, session, run, attemptId } = fixture(t, { enqueue: false });
  // 旧版写入的报告没有运行 ID 和尝试 ID，仅带相同的 turnId。
  store.append(session.id, 'assistant', 'assistant_message', { turnId: run.turnId, content: '旧版编排总结' });
  store.enqueueWorkflowChatDelivery({
    runId: run.id, attemptId, sessionId: session.id, turnId: run.turnId,
  });
  assert.equal(recoverWorkflowChatDeliveries(store, renderSummary, session.id), 1);
  const reports = assistantEvents(store, session.id);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].payload.content, '旧版编排总结');
  assert.equal(store.workflowChatDelivery(run.id, attemptId).status, 'delivered');
});

test('延迟补偿使用提交时的报告快照，不串入后续版本的审测结论', t => {
  const { store, session, run } = fixture(t, { enqueue: false });
  const attemptId = 'attempt-snapshot';
  store.transaction(() => {
    store.updateWorkflowRun(run.id, { status: 'halted', finalReportMd: '## 终审报告\n\n旧版结论：审测通过。' });
    store.enqueueWorkflowChatDelivery({
      runId: run.id,
      attemptId,
      sessionId: session.id,
      turnId: run.turnId,
      reportMd: '# 编排报告\n\n旧版结论：审测通过。',
      runRevision: store.workflowRun(run.id).revision ?? 0,
    });
  });
  // 后续重跑已经改成失败结论；旧尝试的延迟补偿仍必须写入它提交时的报告。
  store.updateWorkflowRun(run.id, {
    status: 'failed',
    finalReportMd: '## 终审报告\n\n新版结论：发现重大问题。',
  });
  assert.equal(
    deliverWorkflowChatResult(store, run.id, attemptId, () => '# 最新报告\n\n新版结论：发现重大问题。'),
    true,
  );
  const reports = assistantEvents(store, session.id);
  assert.equal(reports.length, 1);
  assert.match(reports[0].payload.content, /旧版结论：审测通过/u);
  assert.doesNotMatch(reports[0].payload.content, /新版结论/u);
  const delivery = store.workflowChatDelivery(run.id, attemptId);
  assert.equal(delivery.runRevision, 2);
  assert.match(delivery.reportMd ?? '', /旧版结论/u);
});

test('旧版报告晚到仍保留历史，但全量和增量交接只使用运行当前版本', t => {
  const { store, session, run } = fixture(t, { enqueue: false });
  store.append(session.id, 'user', 'user_message', { turnId: run.turnId, content: '完成编排' });
  const oldRevision = store.workflowRun(run.id).revision ?? 0;
  store.enqueueWorkflowChatDelivery({
    runId: run.id, attemptId: 'attempt-old', sessionId: session.id, turnId: run.turnId,
    reportMd: '# 旧版报告\n\n审测通过。', runRevision: oldRevision,
  });
  store.updateWorkflowRun(run.id, { status: 'failed', finalReportMd: '发现重大问题。' });
  const currentRevision = store.workflowRun(run.id).revision ?? 0;
  store.enqueueWorkflowChatDelivery({
    runId: run.id, attemptId: 'attempt-current', sessionId: session.id, turnId: run.turnId,
    reportMd: '# 新版报告\n\n发现重大问题。', runRevision: currentRevision,
  });
  assert.equal(deliverWorkflowChatResult(store, run.id, 'attempt-current', () => ''), true);
  assert.equal(deliverWorkflowChatResult(store, run.id, 'attempt-old', () => ''), true);

  const events = store.conversationEvents(session.id);
  const reports = events.filter(event => event.type === 'assistant_message');
  assert.deepEqual(reports.map(event => event.payload.runRevision), [currentRevision, oldRevision]);
  const origins = store.workflowReportOrigins(session.id).map(item => ({
    runId: item.runId, turnId: item.turnId, name: item.name ?? '编排', revision: item.revision,
    prompt: item.prompt, attachments: item.attachments ?? [],
  }));
  const handoff = new HandoffBuilder();
  const full = handoff.build(session, undefined, events, undefined, undefined, true, origins);
  assert.match(full.prefix, /新版报告[\s\S]*发现重大问题/u);
  assert.doesNotMatch(full.prefix, /旧版报告|审测通过/u);

  const delta = handoff.build(
    session, { externalSessionId: 'remote', lastSyncedSeq: 1, receiverVersion: 0 },
    events, undefined, undefined, true, origins,
  );
  assert.equal(delta.mode, 'delta_handoff');
  assert.match(delta.prefix, /新版报告[\s\S]*发现重大问题/u);
  assert.doesNotMatch(delta.prefix, /旧版报告|审测通过/u);
});

test('缺少版本字段的历史报告不会继承当前版本，也不会压过当前结论', t => {
  const { store, session, run } = fixture(t, { enqueue: false });
  store.append(session.id, 'user', 'user_message', { turnId: run.turnId, content: '完成编排' });
  store.enqueueWorkflowChatDelivery({
    runId: run.id, attemptId: 'attempt-legacy', sessionId: session.id, turnId: run.turnId,
    reportMd: '# 无版本旧报告\n\n审测通过。',
  });
  store.updateWorkflowRun(run.id, { status: 'failed', finalReportMd: '发现重大问题。' });
  const currentRevision = store.workflowRun(run.id).revision ?? 0;
  store.enqueueWorkflowChatDelivery({
    runId: run.id, attemptId: 'attempt-current', sessionId: session.id, turnId: run.turnId,
    reportMd: '# 当前报告\n\n发现重大问题。', runRevision: currentRevision,
  });
  assert.equal(deliverWorkflowChatResult(store, run.id, 'attempt-current', () => ''), true);
  assert.equal(deliverWorkflowChatResult(store, run.id, 'attempt-legacy', () => ''), true);

  const events = store.conversationEvents(session.id);
  const reports = events.filter(event => event.type === 'assistant_message');
  assert.deepEqual(reports.map(event => event.payload.runRevision), [currentRevision, undefined]);
  const origins = store.workflowReportOrigins(session.id);
  const full = new HandoffBuilder().build(session, undefined, events, undefined, undefined, true, origins);
  assert.match(full.prefix, /当前报告[\s\S]*发现重大问题/u);
  assert.doesNotMatch(full.prefix, /无版本旧报告|审测通过/u);
});

test('自动补偿达到最大次数后停止重试并保留最后错误码', t => {
  const { store, session, run, attemptId } = fixture(t);
  for (let index = 0; index < workflowChatDeliveryMaxAttempts; index++) {
    assert.equal(recoverWorkflowChatDeliveries(store, () => { throw new Error('failed'); }, session.id), 0);
  }
  const failed = store.workflowChatDelivery(run.id, attemptId);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.retryCount, workflowChatDeliveryMaxAttempts);
  assert.equal(failed.lastErrorCode, 'summary_generation_failed');
  assert.equal(recoverWorkflowChatDeliveries(store, renderSummary, session.id), 0);
  assert.equal(store.workflowChatDelivery(run.id, attemptId).retryCount, workflowChatDeliveryMaxAttempts);
});

test('登记待发布记录失败时，运行终态一并回滚', t => {
  const { store, session } = fixture(t, { enqueue: false });
  const run = store.createWorkflowRun({
    sessionId: session.id, workspaceId: 'personal', turnId: 'wf-rollback', prompt: '回滚检查',
    mode: 'full', status: 'implementing', currentPhase: 'implementing', maxRounds: 1, profileSnapshot: {},
  });
  assert.throws(() => {
    store.transaction(() => {
      store.updateWorkflowRun(run.id, { status: 'completed', finalReportMd: '## 终审报告\n\n完成。' });
      throw new Error('enqueue failed');
    });
  }, /enqueue failed/u);
  assert.equal(store.workflowRun(run.id).status, 'implementing');
  assert.equal(store.workflowRun(run.id).finalReportMd, '');
});
