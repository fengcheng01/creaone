import { handoffMeasurements } from '../src/runtime/request-footprint.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MockLanguageModelV3 } from 'ai/test';
import { createKeychain } from '../electron/keychain.ts';
import { ContextDeliveryTracker, contextBlockDigest } from '../src/runtime/context-delivery.ts';
import {
  TASK_STATE_MAX_BYTES,
  buildTaskStateBlocks,
  collectTaskState,
  isTaskStateRecoverySignal,
} from '../src/runtime/task-state-recovery.ts';
import { ClaudeCodeAdapter } from '../src/runtime/harnesses/claude-code-adapter.ts';
import { CodexAdapter } from '../src/runtime/harnesses/codex-adapter.ts';
import { SessionTitleService } from '../src/runtime/session-title.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { defaultTaskBudgetLimits, TaskBudgetLedger } from '../src/runtime/task-budget.ts';
import {
  buildComputerUseGuidance,
  COMPUTER_USE_COMPACT_GUIDANCE,
  COMPUTER_USE_GUIDANCE,
  hasDesktopTaskIntent,
} from '../src/tools/desktop-tools.ts';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { Store } from '../src/storage/db.ts';
import { PersonalAssistantRepository } from '../src/storage/personal-assistant-repository.ts';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

async function waitUntil(fn, timeoutMs = 5000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise(resolve => setTimeout(resolve, stepMs));
  }
  throw new Error('等待条件超时');
}

function makeFakeExternalAdapter(onRun, options = {}) {
  const id = options.id ?? 'claude-code';
  const name = options.name ?? 'Mock Claude Code';
  const capabilities = {
    canBeMaster: true,
    canBeWorker: true,
    canInjectMcp: options.canInjectMcp ?? true,
    supportsModelOverride: true,
    supportsReasoning: false,
    supportsResume: true,
    supportsSteering: false,
    supportsSharedModel: false,
    supportsOfficeAndBrowser: true,
    enforcedReadOnly: true,
    ...(options.capabilities ?? {}),
  };
  return {
    id,
    name,
    kind: options.kind ?? 'cli',
    capabilities,
    async probe() {
      return {
        id,
        name,
        available: true,
        authenticated: true,
        nativeAuthenticated: true,
        defaultModel: options.defaultModel ?? 'claude-sonnet-4-5',
        models: options.models ?? [
          { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', isDefault: true },
          { id: 'claude-opus-4-5', name: 'Claude Opus 4.5' },
        ],
        capabilities: { ...capabilities, ...(options.probeCapabilities ?? {}) },
      };
    },
    resolveExecutable() {
      return process.execPath;
    },
    async run(request, callbacks) {
      return onRun(request, callbacks);
    },
  };
}

function makeFakeClaudeAdapter(onRun, options = {}) {
  return makeFakeExternalAdapter(onRun, options);
}

test('P0-1：ContextDeliveryTracker 原生压缩按需恢复、权限模式隔离、移除块清理与脱敏统计', t => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-ctx-eff-'));
  const store = new Store(dir);
  const tracker = new ContextDeliveryTracker(store);
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'claude-code' }).id;
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const baseScope = {
    scopeKey: `chat:${sessionId}:claude-code`,
    sessionId,
    harnessId: 'claude-code',
    externalSessionId: 'ext-s1',
    requireExternalSessionMatch: true,
    routeId: 'native:claude-sonnet-4-5',
    permissionCap: '',
    permissionMode: 'standard',
    cwd: dir,
    compactionCursor: 0,
    nativeCompactionEpoch: 0,
  };

  const blocks = [
    { key: 'scene', content: '场景：编码助手。', reinjectAfterNativeCompaction: true },
    { key: 'memory', content: '记忆：项目使用 TypeScript 严格模式。' },
    { key: 'browser_route', content: '浏览器锁定：Microsoft Edge。', reinjectAfterNativeCompaction: true },
    { key: 'skill_catalog', content: '技能目录：a / b / c。' },
    { key: 'skill_active', content: '显式技能正文：严格遵守规范。', reinjectAfterNativeCompaction: true },
    { key: 'secret_like', content: 'sk-test-SECRET-NEVER-LEAK-IN-TELEMETRY' },
  ];

  // 首次投递：新增比例 100%，脱敏统计不含原文与密钥
  const plan1 = tracker.planDelivery(baseScope, blocks);
  assert.equal(plan1.rebuilt, true);
  assert.equal(plan1.telemetry.reinjectReason, 'no_history');
  assert.equal(plan1.telemetry.newOrChangedRatio, 1);
  assert.equal(plan1.telemetry.duplicateSkippedRatio, 0);
  const serialized = JSON.stringify(plan1.telemetry);
  assert.equal(serialized.includes('SECRET-NEVER-LEAK'), false, '脱敏统计绝不能包含上下文原文');
  assert.equal(serialized.includes('Microsoft Edge'), false, '脱敏统计绝不能包含业务正文');
  assert.equal(serialized.includes('sk-test'), false, '脱敏统计绝不能包含疑似密钥');
  tracker.commitDelivery(plan1, 'ext-s1');

  // 连续续发：0 重复投递
  const plan2 = tracker.planDelivery(baseScope, blocks);
  assert.equal(plan2.rebuilt, false);
  assert.equal(plan2.toDeliver.length, 0);
  assert.equal(plan2.telemetry.duplicateSkippedRatio, 1);
  assert.equal(plan2.telemetry.reinjectReason, 'none');

  // 原生上下文压缩：不标记 rebuilt，仅重投 reinjectAfterNativeCompaction: true 块
  const epoch1 = tracker.recordNativeCompaction(baseScope.scopeKey);
  assert.equal(epoch1, 1);
  const planAfterCompact = tracker.planDelivery({ ...baseScope, nativeCompactionEpoch: epoch1 }, blocks);
  assert.equal(planAfterCompact.rebuilt, false, '原生压缩不应触发全量历史重建');
  assert.equal(planAfterCompact.invalidateReason, 'native_compacted');
  assert.equal(planAfterCompact.telemetry.reinjectReason, 'native_compacted');
  assert.deepEqual(
    planAfterCompact.toDeliver.map(b => b.key).sort(),
    ['browser_route', 'scene', 'skill_active'],
    '原生压缩后仅应重新投递标记为必要的恢复块',
  );
  assert.deepEqual(
    planAfterCompact.skippedKeys.sort(),
    ['memory', 'secret_like', 'skill_catalog'],
    '非必要未变化块在原生压缩后仍应跳过',
  );
  assert.ok(planAfterCompact.telemetry.duplicateSkippedRatio > 0 && planAfterCompact.telemetry.newOrChangedRatio < 1);
  tracker.commitDelivery(planAfterCompact, 'ext-s1');

  // 动态块移除后再次出现：应能正确重新投递（不再因旧哈希残留漏投）
  const withoutBrowser = blocks.filter(b => b.key !== 'browser_route');
  const planRemoved = tracker.planDelivery({ ...baseScope, nativeCompactionEpoch: epoch1 }, withoutBrowser);
  tracker.commitDelivery(planRemoved, 'ext-s1');
  const planReadded = tracker.planDelivery({ ...baseScope, nativeCompactionEpoch: epoch1 }, blocks);
  assert.deepEqual(planReadded.toDeliver.map(b => b.key), ['browser_route'], '已移除动态块重新出现时必须重投');

  // 权限模式变化（standard -> full）：必须触发重建并归因 permission_changed
  const planPerm = tracker.planDelivery({ ...baseScope, nativeCompactionEpoch: epoch1, permissionMode: 'full' }, blocks);
  assert.equal(planPerm.rebuilt, true);
  assert.equal(planPerm.invalidateReason, 'permission_changed');

  // 切换模型路由：必须触发重建并归因 route_changed
  const planRoute = tracker.planDelivery({ ...baseScope, nativeCompactionEpoch: epoch1, routeId: 'native:claude-opus-4-5' }, blocks);
  assert.equal(planRoute.rebuilt, true);
  assert.equal(planRoute.invalidateReason, 'route_changed');

  // 运行时动态追加块（模拟 ACP/Pi 握手挂载 MCP 后）：planAdditionalBlocks 同样去重。
  // 合并计划以本轮当前计划为基底；生成后若已有更新提交，晚到的旧计划会被丢弃而不是回写。
  const extra = [{ key: 'desktop_guidance', content: '桌面规则：按最小权限授权。' }];
  const plan3 = tracker.planDelivery({ ...baseScope, nativeCompactionEpoch: epoch1 }, blocks);
  const addFirst = tracker.planAdditionalBlocks(plan3, extra);
  assert.equal(addFirst.toDeliver.length, 1);
  tracker.commitDelivery(addFirst.mergedPlan, 'ext-s1');
  const addSecond = tracker.planAdditionalBlocks(
    tracker.planDelivery({ ...baseScope, nativeCompactionEpoch: epoch1 }, blocks), extra);
  assert.equal(addSecond.toDeliver.length, 0, '已提交的动态追加块在续发时不得重复注入');
});

test('P0-2b：投递确认以计划生成时的代次为准，晚到旧计划不覆盖新绑定与块哈希', t => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-ctx-epoch-'));
  const store = new Store(dir);
  const tracker = new ContextDeliveryTracker(store);
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'claude-code' }).id;
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const scope = {
    scopeKey: `chat:${sessionId}:claude-code`, sessionId, harnessId: 'claude-code', externalSessionId: 'ext-s1',
    requireExternalSessionMatch: true, routeId: 'native:m', permissionCap: '', permissionMode: 'standard', cwd: dir, compactionCursor: 0,
  };
  const scene = content => ({ key: 'scene', content, reinjectAfterNativeCompaction: true });
  const memory = { key: 'memory', content: '记忆：严格模式。' };
  const blocks = [scene('场景：编码助手。'), memory];
  const record = (key = scope.scopeKey) => store.loadContextDeliveryRecord(key);
  tracker.commitDelivery(tracker.planDelivery(scope, blocks), 'ext-s1');

  // 1) 续发计划 → 原生压缩通知 → 确认旧计划：已确认代次停留在计划看到的代次，下次计划必须重投恢复块
  const inflight = tracker.planDelivery(scope, blocks);
  assert.equal(inflight.toDeliver.length, 0);
  tracker.recordNativeCompaction(scope.scopeKey);
  tracker.commitDelivery(inflight, 'ext-s1');
  assert.equal(record().nativeCompactionEpoch, 1, '持久化最新代次随通知推进');
  assert.equal(record().deliveredCompactionEpoch, 0, '旧计划的确认不得把已确认代次推到通知之后');
  const afterLate = tracker.planDelivery(scope, blocks);
  assert.equal(afterLate.invalidateReason, 'native_compacted');
  assert.deepEqual(afterLate.toDeliver.map(b => b.key), ['scene'], '必要恢复块不能因晚到确认而丢失');
  tracker.commitDelivery(afterLate, 'ext-s1');
  assert.equal(record().deliveredCompactionEpoch, 1);

  // 2) 重投计划确认前再收到一次通知：最新代次保留，已确认代次只推进到该计划实际覆盖的代次
  const beforeSecond = tracker.planDelivery(scope, blocks);
  tracker.recordNativeCompaction(scope.scopeKey);
  tracker.commitDelivery(beforeSecond, 'ext-s1');
  assert.deepEqual([record().nativeCompactionEpoch, record().deliveredCompactionEpoch], [2, 1]);
  assert.deepEqual(tracker.planDelivery(scope, blocks).toDeliver.map(b => b.key), ['scene']);

  // 3) 旧线程的晚到计划不得覆盖新线程的绑定与哈希
  const staleForOldThread = tracker.planDelivery(scope, blocks);
  const newThread = { ...scope, externalSessionId: 'ext-s2' };
  const newBlocks = [scene('场景：新的要求。'), memory];
  assert.equal(tracker.planDelivery(newThread, newBlocks).invalidateReason, 'external_session_changed');
  tracker.commitDelivery(tracker.planDelivery(newThread, newBlocks), 'ext-s2');
  tracker.commitDelivery(staleForOldThread, 'ext-s1');
  assert.equal(record().externalSessionId, 'ext-s2', '旧线程计划的确认不得改回旧绑定');
  assert.equal(record().blocks.scene, contextBlockDigest('场景：新的要求。'));
  assert.equal(tracker.planDelivery(newThread, newBlocks).toDeliver.length, 0);

  // 4) 旧哈希的晚到计划不得覆盖已更新的块哈希，避免下次无谓重投
  const staleHashPlan = tracker.planDelivery(newThread, blocks);
  assert.deepEqual(staleHashPlan.toDeliver.map(b => b.key), ['scene']);
  const newest = [scene('场景：更新二。'), memory];
  tracker.commitDelivery(tracker.planDelivery(newThread, newest), 'ext-s2');
  tracker.commitDelivery(staleHashPlan, 'ext-s2');
  assert.equal(record().blocks.scene, contextBlockDigest('场景：更新二。'), '旧哈希不得回写');
  assert.equal(tracker.planDelivery(newThread, newest).toDeliver.length, 0, '不得因旧哈希回写而重复投递');

  // 5) 首次投递确认前就收到通知（记录仅由通知播种）：最新代次不回退，差距保留到下次计划
  const freshScope = { ...scope, scopeKey: `chat:${sessionId}:codex`, harnessId: 'codex', externalSessionId: 'ext-c1', routeId: 'native:c' };
  const firstPlan = tracker.planDelivery(freshScope, blocks);
  tracker.recordNativeCompaction(freshScope.scopeKey, freshScope);
  tracker.commitDelivery(firstPlan, 'ext-c1');
  assert.deepEqual([record(freshScope.scopeKey).nativeCompactionEpoch, record(freshScope.scopeKey).deliveredCompactionEpoch], [1, 0]);
  assert.equal(tracker.planDelivery(freshScope, blocks).invalidateReason, 'native_compacted');

  const late = tracker.planDelivery(freshScope, blocks);
  tracker.invalidateScope(freshScope.scopeKey);
  tracker.commitDelivery(late, 'ext-c1');
  assert.equal(record(freshScope.scopeKey), undefined, '失效后收到迟到确认不得恢复旧记录');
  const firstAttempt = tracker.planDelivery(freshScope, blocks);
  tracker.invalidateSession(sessionId);
  const nextAttempt = tracker.planDelivery(freshScope, blocks);
  tracker.commitDelivery(firstAttempt, 'old');
  assert.equal(record(freshScope.scopeKey), undefined, '无历史的首次计划同样受会话失效保护');
  tracker.commitDelivery(nextAttempt, 'new');
  assert.equal(record(freshScope.scopeKey).externalSessionId, 'new');
});

test('P0-2b：任务状态补缺只从来源白名单提取，按字节上限保留最新条目且不产 alwaysDeliver 块', () => {
  const seq = (type, payload) => ({ id: 'e-' + type, sessionId: 's', seq: 0, role: 'user', type, payload, createdAt: '2026-12-30T00:00:00.000Z' });
  const events = [
    seq('user_message', { turnId: 't1', content: '修复订单重复扣款，不改公开接口' }),
    seq('assistant_message', { turnId: 't1', content: '正在检查' }),
    seq('tool_result', { turnId: 't1', callId: 'c1', toolName: 'read_file', ok: true, summary: '读取成功 500 行\n第二行' }),
    seq('tool_result', { turnId: 't1', callId: 'c2', toolName: 'npm_test', ok: false, summary: 'AssertionError expected 1 to equal 2\n    at orders.test:42' }),
    seq('snapshot_created', { turnId: 't1', snapshot: { id: 'snap-77', filePath: '/x', isNew: true, additions: 1, deletions: 0 } }),
    seq('turn_instruction', { turnId: 't1', content: '补一条并发回归测试 sk-test-SECRET-NEVER-LEAK' }),
    seq('user_message', { turnId: 't3', content: '这是当前轮输入，不应作为缺项重复' }),
  ].map((event, index) => ({ ...event, seq: index + 1 }));

  const items = collectTaskState({ events, currentTurnId: 't3' });
  assert.equal(items.goal.length, 2, '只取用户消息与轮中引导，当前轮输入与助手过渡语不进入');
  assert.equal(items.goal[0], '用户要求：修复订单重复扣款，不改公开接口');
  assert.match(items.goal[1], /^用户要求：补一条并发回归测试 /u);
  assert.doesNotMatch(items.goal[1], /sk-test-SECRET/u, '补缺文本必须脱敏');
  assert.deepEqual(items.evidence, ['失败：npm_test：AssertionError expected 1 to equal 2', '最近快照 snap-77'],
    '只保留失败结果首行与快照引用，成功输出与堆栈不进入');

  const blocks = buildTaskStateBlocks({ events, currentTurnId: 't3' });
  assert.deepEqual(blocks.map(block => block.key), ['task_goal', 'task_evidence']);
  assert.ok(blocks.every(block => block.reinjectAfterNativeCompaction === true && block.alwaysDeliver === undefined));
  assert.match(blocks[0].content, /当前任务目标与最新纠正[\s\S]*修复订单重复扣款/u);
  assert.doesNotMatch(blocks[0].content, /当前轮输入/u);

  // 内置摘要已覆盖的历史不再补入；没有可补项时不产出块。
  assert.deepEqual(buildTaskStateBlocks({ events, compactedBeforeSeq: 6, currentTurnId: 't3' }), []);
  // 超过上限时保留最新的条目，总字节数不超过 TASK_STATE_MAX_BYTES。
  const long = Array.from({ length: 6 }, (_, index) => ({
    ...seq('user_message', { turnId: 'old' + index, content: `第${index}项要求：` + '约束'.repeat(120) }), seq: index + 1,
  }));
  const budgeted = buildTaskStateBlocks({ events: long, currentTurnId: 'now' })[0];
  assert.ok(budgeted, '有缺项时应产出目标块');
  assert.ok(Buffer.byteLength(budgeted.content, 'utf8') <= TASK_STATE_MAX_BYTES);
  assert.match(budgeted.content, /第5项要求/u, '优先保留最新条目');
  assert.doesNotMatch(budgeted.content, /第0项要求|第1项要求/u, '装不下的旧条目不得尾拼');
});

test('任务状态补缺按业务目标隔离，不把逻辑账本起点当成业务任务边界', () => {
  const seq = (type, turnId, payload, index, id = `event-${index}`) => ({
    id, sessionId: 's', seq: index, role: type === 'user_message' ? 'user' : 'system',
    type, payload: { turnId, ...payload }, createdAt: '2026-12-30T00:00:00.000Z',
  });
  const oldTask = [
    seq('user_message', 'english', { content: '请写英文季度报告' }, 1, 'old-user'),
    seq('tool_result', 'english', {
      toolName: 'run_shell', ok: false, summary: '报告检查失败',
      output: { exitCode: 1, stderr: 'ReportTemplateError: 旧英文模板失败' },
    }, 2),
    seq('turn_completed', 'english', { finishReason: 'stop' }, 3),
  ];
  const switched = [
    ...oldTask,
    seq('user_message', 'chinese', { content: '取消英文报告，改做中文日报' }, 4),
    seq('turn_completed', 'chinese', { finishReason: 'stop' }, 5),
  ];
  const input = {
    events: switched, sessionId: 's', startTurnId: 'english', currentTurnId: 'follow-up',
    currentContent: '继续整理中文日报，核对数据来源',
  };
  const recovered = collectTaskState(input);
  assert.deepEqual(recovered.goal, ['用户要求：取消英文报告，改做中文日报']);
  assert.deepEqual(recovered.evidence, [], '旧英文任务的失败证据不得跨目标恢复');
  assert.doesNotMatch(JSON.stringify(recovered), /英文季度报告|旧英文模板失败/u);

  assert.deepEqual(collectTaskState({
    ...input, events: oldTask, currentTurnId: 'chinese', currentContent: '取消英文报告，改做中文日报',
  }), { goal: [], open: [], evidence: [] }, '本次消息已经明确撤回并替换旧目标时，不得先回填旧任务');

  assert.deepEqual(collectTaskState({
    ...input, events: oldTask, currentTurnId: 'chinese', currentContent: '取消英文报告，改做中文日报',
    workflow: {
      sessionId: 's', turnId: 'english', workspaceId: 'w', status: 'halted', currentPhase: 'halted',
      round: 1, planVersion: 1, stages: [], reviews: [{
        round: 1, planVersion: 1, passed: false, issues: [{ severity: 'major', id: 'old-issue', summary: '旧报告问题' }],
      }],
    },
  }), { goal: [], open: [], evidence: [] }, '业务目标替换时不得继续回填旧编排待办');

  assert.deepEqual(collectTaskState({
    ...input, events: oldTask, currentTurnId: 'unrelated', currentContent: '写一份中文日报',
  }), { goal: [], open: [], evidence: [] }, '任务结束后归属不明的新要求按新目标处理');

  const aborted = oldTask.slice(0, 2).concat(seq('turn_completed', 'english', { finishReason: 'aborted' }, 3));
  assert.match(collectTaskState({
    ...input, events: aborted, currentTurnId: 'resume', currentContent: '继续刚才的任务并保留原始报错',
  }).goal[0], /请写英文季度报告/u, '明确续做中止轮次时仍可恢复原任务');

  const explicitlyLinked = collectTaskState({
    ...input, events: oldTask, currentTurnId: 'follow', currentContent: '核对报告中的数据来源',
    replyToEventId: 'old-user',
  });
  assert.match(explicitlyLinked.goal[0], /请写英文季度报告/u, '显式引用历史消息可建立任务归属');

  const completedTask = oldTask.slice(0, 2).concat(
    seq('task_completed', 'english', {
      task: { id: 'task-1', parentTurnId: 'english', status: 'completed', summary: '已完成' },
    }, 3),
  );
  assert.deepEqual(collectTaskState({
    ...input, events: completedTask, currentTurnId: 'new', currentContent: '写一份中文日报',
  }), { goal: [], open: [], evidence: [] }, '任务完成事件后的无关联新要求不得继承旧任务');
  assert.deepEqual(collectTaskState({
    ...input, events: completedTask, currentTurnId: 'repeat', currentContent: '请写英文季度报告',
  }), { goal: [], open: [], evidence: [] }, '普通完成后的同文重发必须建立新业务段');

  const replacedWithReply = [
    ...oldTask,
    seq('user_message', 'chinese', {
      content: '取消英文报告，改做中文日报', replyTo: { messageId: 'old-user' },
    }, 4, 'chinese-user'),
    seq('turn_completed', 'chinese', { finishReason: 'stop' }, 5),
  ];
  const replacedReplyState = collectTaskState({
    ...input, events: replacedWithReply,
  });
  assert.deepEqual(replacedReplyState.goal, ['用户要求：取消英文报告，改做中文日报']);
  assert.deepEqual(replacedReplyState.evidence, [],
    '历史消息即使引用旧目标，正文明确撤回并替换后也不得把旧失败接回当前任务');

  const replacedAborted = [
    ...oldTask,
    seq('user_message', 'chinese', { content: '取消英文报告，改做中文日报' }, 4),
    seq('tool_result', 'chinese', {
      toolName: 'run_shell', ok: false, summary: '中文日报检查失败',
      output: { exitCode: 2, aggregatedOutput: 'ChineseReportError: 中文模板失败' },
    }, 5),
    seq('turn_completed', 'chinese', { finishReason: 'aborted' }, 6),
  ];
  const retriedReplacement = collectTaskState({
    ...input, events: replacedAborted, currentTurnId: 'retry', currentContent: '取消英文报告，改做中文日报',
  });
  assert.deepEqual(retriedReplacement.goal, ['用户要求：取消英文报告，改做中文日报']);
  assert.deepEqual(retriedReplacement.evidence,
    ['失败：run_shell：退出码 2：ChineseReportError: 中文模板失败']);
  assert.doesNotMatch(JSON.stringify(retriedReplacement), /英文季度报告|旧英文模板失败/u,
    '替换目标中止后原样重发只恢复中文日报段，不能按首次替换再次清空或带回英文旧任务');
});

test('任务状态补缺只按完整原文判断已覆盖，空间不足时明确标记缺失', () => {
  const prefix = '需'.repeat(120);
  const middle = '【中间必须保留数据库审计】';
  const suffix = '求'.repeat(120);
  const full = prefix + middle + suffix;
  const excerpt = prefix.slice(0, 120) + '…' + suffix.slice(-120);
  const events = [
    { id: 'long-user', sessionId: 's', seq: 1, role: 'user', type: 'user_message',
      payload: { turnId: 'start', content: full }, createdAt: '2026-12-30T00:00:00.000Z' },
    { id: 'done', sessionId: 's', seq: 2, role: 'system', type: 'turn_completed',
      payload: { turnId: 'start', finishReason: 'stop' }, createdAt: '2026-12-30T00:00:01.000Z' },
  ];
  const input = {
    events, sessionId: 's', startTurnId: 'start', currentTurnId: 'next',
    currentContent: '继续处理并保留中间约束', visible: [excerpt],
  };
  const items = collectTaskState(input);
  assert.equal(items.goal.length, 1, '首尾摘录一致不能证明长要求的中间约束已经送达');
  assert.ok(items.goal[0].includes(middle), '预算允许时应保留完整要求');

  const complete = buildTaskStateBlocks(input);
  assert.match(complete[0].content, /中间必须保留数据库审计/u);

  const incomplete = buildTaskStateBlocks({ ...input, maxBytes: 240 });
  assert.ok(incomplete.length, '空间不足时仍应留下可定位的缺失说明');
  assert.match(incomplete[0].content, /用户要求未完整恢复（消息 #1，原文 \d+ 字符；当前恢复空间不足/u);
  assert.doesNotMatch(incomplete[0].content, /需{20}|求{20}/u, '不得用首尾截断片段冒充完整要求');

  const compactIncomplete = buildTaskStateBlocks({ ...input, maxBytes: 100 });
  assert.ok(compactIncomplete.length && compactIncomplete[0].content.length > 0);
  assert.match(compactIncomplete[0].content, /用户要求未完整恢复：#1/u,
    '预算更小时仍须保留消息序号，并明确标记要求未完整恢复');
  assert.doesNotMatch(compactIncomplete[0].content, /需{20}|求{20}/u);

  const tinyIncomplete = buildTaskStateBlocks({ ...input, maxBytes: 30 });
  assert.ok(tinyIncomplete.length && tinyIncomplete[0].content.length > 0,
    '几十字节仍足够记录缺失事实，不得静默丢弃必要约束');
  assert.match(tinyIncomplete[0].content, /#1/u);
  assert.match(tinyIncomplete[0].content, /缺失/u);
  assert.ok(Buffer.byteLength(tinyIncomplete[0].content, 'utf8') <= 30);
  assert.doesNotMatch(tinyIncomplete[0].content, /需{20}|求{20}/u);

  const noLookup = buildTaskStateBlocks({ ...input, maxBytes: 300, historyLookup: false });
  assert.match(noLookup[0].content, /该历史未包含在本次交接中/u,
    '目标引擎没有历史查询工具时不得给出无法执行的回查指引');
  const withLookup = buildTaskStateBlocks({ ...input, maxBytes: 300, historyLookup: true });
  assert.match(withLookup[0].content, /请按序号回查/u,
    '目标引擎实际提供历史查询工具时应保留精确回查指引');
  const tinyNoLookup = buildTaskStateBlocks({ ...input, maxBytes: 30, historyLookup: false });
  assert.match(tinyNoLookup[0]?.content ?? '', /缺失.*#1.*未交接|缺失#1.*未交接/u,
    '短预算且无历史工具时仍须说明缺失与未交接');
  assert.ok(Buffer.byteLength(tinyNoLookup[0]?.content ?? '', 'utf8') <= 30);

  assert.deepEqual(buildTaskStateBlocks({ ...input, visible: [full] }), [],
    '只有完整原文实际可见时才视为已覆盖');

  const whitespaceGoal = '保留以下原文：\n第一行  两个空格\n  第二行缩进';
  const spacedInput = {
    events: [
      { id: 'spaced-user', sessionId: 's', seq: 1, role: 'user', type: 'user_message',
        payload: { turnId: 'spaced', content: whitespaceGoal }, createdAt: '2026-12-30T00:00:00.000Z' },
      { id: 'spaced-done', sessionId: 's', seq: 2, role: 'system', type: 'turn_completed',
        payload: { turnId: 'spaced', finishReason: 'stop' }, createdAt: '2026-12-30T00:00:01.000Z' },
    ],
    sessionId: 's', startTurnId: 'spaced', currentTurnId: 'next', currentContent: '继续处理',
    visible: ['保留以下原文： 第一行 两个空格 第二行缩进'],
  };
  assert.equal(collectTaskState(spacedInput).goal[0], '用户要求：' + whitespaceGoal,
    '仅空白或换行被压平的副本不能证明带格式原文已完整送达');
  assert.deepEqual(buildTaskStateBlocks({ ...spacedInput, visible: [whitespaceGoal] }), []);

  const indentedRequest = '请写入配置：\nserver:\n  port: 8080';
  const indentedEvents = [
    { id: 'indented-user', sessionId: 's', seq: 1, role: 'user', type: 'user_message',
      payload: { turnId: 'indented', content: indentedRequest }, createdAt: '2026-12-30T00:00:00.000Z' },
    { id: 'indented-aborted', sessionId: 's', seq: 2, role: 'system', type: 'turn_completed',
      payload: { turnId: 'indented', finishReason: 'aborted' }, createdAt: '2026-12-30T00:00:01.000Z' },
  ];
  assert.deepEqual(collectTaskState({
    events: indentedEvents, sessionId: 's', startTurnId: 'indented', currentTurnId: 'retry',
    currentContent: indentedRequest,
  }).goal, ['用户要求：' + indentedRequest], '被中止轮次原样重发时必须保留内部缩进并通过重试');
  assert.deepEqual(collectTaskState({
    events: indentedEvents, sessionId: 's', startTurnId: 'indented', currentTurnId: 'changed',
    currentContent: '请写入配置：\nserver:\n    port: 8080',
  }), { goal: [], open: [], evidence: [] },
  '只改变缩进的“原样重发”不是同一要求，不得回填旧缩进并形成冲突指令');

  const secretBoundGoal = 'ERROR: token=abc-123 保留旧接口并跑回归';
  const secretBoundEvents = [
    { id: 'secret-goal', sessionId: 's', seq: 1, role: 'user', type: 'user_message',
      payload: { turnId: 'secret', content: secretBoundGoal }, createdAt: '2026-12-30T00:00:00.000Z' },
    { id: 'secret-done', sessionId: 's', seq: 2, role: 'system', type: 'turn_completed',
      payload: { turnId: 'secret', finishReason: 'stop' }, createdAt: '2026-12-30T00:00:01.000Z' },
  ];
  const secretInput = {
    events: secretBoundEvents, sessionId: 's', startTurnId: 'secret', currentTurnId: 'next',
    currentContent: '继续处理',
  };
  const secretGoal = collectTaskState({ ...secretInput, visible: ['[已隐藏]'] }).goal[0];
  assert.equal(secretGoal, '用户要求：ERROR: [已隐藏] 保留旧接口并跑回归',
    '脱敏必须保留同一要求中的非敏感业务约束');
  assert.equal(collectTaskState({
    ...secretInput, visible: ['ERROR: token=abc-123 保留旧接口并跑回归'],
  }).goal.length, 0, '完整可见原文在同样脱敏后才算覆盖，单个脱敏占位符不能证明覆盖');

  const secretRetryEvents = [
    secretBoundEvents[0],
    { ...secretBoundEvents[1], payload: { turnId: 'secret', finishReason: 'aborted' } },
  ];
  assert.equal(collectTaskState({
    ...secretInput, events: secretRetryEvents, currentContent: secretBoundGoal,
  }).goal.length, 1, '完全相同的中止请求可以重放');
  assert.deepEqual(collectTaskState({
    ...secretInput, events: secretRetryEvents,
    currentContent: 'ERROR: token=other-999 保留旧接口并跑回归',
  }), { goal: [], open: [], evidence: [] },
  '脱敏前内容不同的请求不能仅因展示占位符相同而被当成原样重发');
});

test('任务状态恢复拒绝未锚定的续发词，并把局部修订留在当前业务段', () => {
  const event = (id, seq, type, turnId, payload = {}) => ({
    id, sessionId: 's', seq, role: type === 'user_message' ? 'user' : 'system',
    type, payload: { turnId, ...payload }, createdAt: '2026-12-30T00:00:00.000Z',
  });
  const events = [
    event('goal', 1, 'user_message', 'report', { content: '写季度报告并跑回归' }),
    event('fail', 2, 'tool_result', 'report', {
      toolName: 'run_shell', ok: false, summary: 'ReportError: 英文标题检查失败',
      output: { exitCode: 1, stderr: 'ReportError: 英文标题检查失败' },
    }),
    event('done', 3, 'turn_completed', 'report', { finishReason: 'stop' }),
  ];
  const collect = currentContent => collectTaskState({
    events, sessionId: 's', startTurnId: 'report', currentTurnId: 'now', currentContent,
  });

  for (const currentContent of ['压缩后续发', '再次续发', '续写']) {
    assert.match(collect(currentContent).goal[0] ?? '', /写季度报告并跑回归/u,
      `整句续发指令仍应恢复当前任务：${currentContent}`);
  }
  for (const currentContent of ['实现自动续写', '给编辑器增加自动续做']) {
    assert.deepEqual(collect(currentContent), { goal: [], open: [], evidence: [] },
      `新需求中恰好以续发词结尾不得接回旧任务：${currentContent}`);
  }
  for (const currentContent of [
    '取消报告里的英文标题，改为中文标题',
    '保留报告结构，取消英文摘要，改为中文摘要',
    '取消报告草稿里的旧数据，改为最新季度数据',
    '取消英文报告的英文标题，改为中文标题',
    '把英文报告的标题改为中文标题',
    '保留报告结构且把英文摘要改为中文摘要',
    '保持报告结构，并取消英文摘要',
  ]) {
    assert.deepEqual(collect(currentContent), {
      goal: ['用户要求：写季度报告并跑回归'],
      open: [],
      evidence: ['失败：run_shell：退出码 1：ReportError: 英文标题检查失败'],
    }, `局部修订仍属于当前任务：${currentContent}`);
  }
  const locallyRevised = [
    events[0], events[1],
    event('revise', 3, 'turn_instruction', 'report', { content: '取消报告里的英文标题，改为中文标题' }),
    event('revised-done', 4, 'turn_completed', 'report', { finishReason: 'stop' }),
  ];
  assert.match(collectTaskState({
    events: locallyRevised, sessionId: 's', startTurnId: 'report',
    currentTurnId: 'now', currentContent: '继续季度报告',
  }).goal[0] ?? '', /写季度报告并跑回归/u,
  '局部修订不能像整任务替换一样遮蔽原业务主题');

  const mappedReplacement = [
    event('old-goal', 1, 'user_message', 'report', { content: '请写英文季度报告' }),
    event('old-fail', 2, 'tool_result', 'report', {
      toolName: 'run_shell', ok: false, summary: 'OldReportError: 旧英文模板失败',
      output: { exitCode: 1, stderr: 'OldReportError: 旧英文模板失败' },
    }),
    event('replace', 3, 'turn_instruction', 'report', { content: '取消英文报告，改做中文日报' }),
    event('new-fail', 4, 'tool_result', 'report', {
      toolName: 'run_shell', ok: false, summary: 'ChineseReportError: 中文模板失败',
      output: { exitCode: 2, stderr: 'ChineseReportError: 中文模板失败' },
    }),
    event('replace-done', 5, 'turn_completed', 'report', { finishReason: 'stop' }),
  ];
  const replacedInTurn = collectTaskState({
    events: mappedReplacement, sessionId: 's', startTurnId: 'report',
    currentTurnId: 'now', currentContent: '继续处理',
  });
  assert.deepEqual(replacedInTurn.goal, ['用户要求：取消英文报告，改做中文日报']);
  assert.deepEqual(replacedInTurn.evidence,
    ['失败：run_shell：退出码 2：ChineseReportError: 中文模板失败'],
  '同轮 turn_instruction 的整任务替换必须切断旧目标与旧失败');

  for (const replacement of ['当前任务改成中文日报', '这个任务换成中文日报', '这项需求改为中文日报']) {
    const switched = [
      event('old-goal', 1, 'user_message', 'report', { content: '请写英文季度报告' }),
      event('old-fail', 2, 'tool_result', 'report', {
        toolName: 'run_shell', ok: false, summary: 'OldReportError: 旧英文模板失败',
        output: { exitCode: 1, stderr: 'OldReportError: 旧英文模板失败' },
      }),
      event('switch-goal', 3, 'user_message', 'chinese', { content: replacement }),
      event('switch-fail', 4, 'tool_result', 'chinese', {
        toolName: 'run_shell', ok: false, summary: 'ChineseReportError: 中文模板失败',
        output: { exitCode: 2, stderr: 'ChineseReportError: 中文模板失败' },
      }),
      event('switch-done', 5, 'turn_completed', 'chinese', { finishReason: 'stop' }),
    ];
    const switchedState = collectTaskState({
      events: switched, sessionId: 's', startTurnId: 'report',
      currentTurnId: 'now', currentContent: '继续处理',
    });
    assert.deepEqual(switchedState.goal, ['用户要求：' + replacement]);
    assert.deepEqual(switchedState.evidence,
      ['失败：run_shell：退出码 2：ChineseReportError: 中文模板失败'],
    `整任务替换不得被续发规则误接回旧任务：${replacement}`);
  }
});

test('用户撤回关闭旧业务段且不成为后续恢复目标', () => {
  const event = (id, seq, type, turnId, payload = {}) => ({
    id, sessionId: 's', seq, role: type === 'user_message' ? 'user' : 'system',
    type, payload: { turnId, ...payload }, createdAt: '2026-12-30T00:00:00.000Z',
  });
  const original = [
    event('goal', 1, 'user_message', 'report', { content: '请写英文季度报告' }),
    event('fail', 2, 'tool_result', 'report', {
      toolName: 'run_shell', ok: false, summary: 'ReportError: 旧失败',
      output: { exitCode: 1, stderr: 'ReportError: 旧失败' },
    }),
    event('done', 3, 'turn_completed', 'report', { finishReason: 'stop' }),
  ];

  for (const cancellation of ['停止英文季度报告', '取消英文季度报告']) {
    const sameTurn = [
      original[0],
      event('cancel', 2, 'turn_instruction', 'report', { content: cancellation }),
      ...original.slice(1).map(item => ({ ...item, seq: item.seq + 1 })),
    ];
    for (const currentContent of ['继续处理', '继续英文季度报告']) {
      assert.deepEqual(collectTaskState({
        events: sameTurn, sessionId: 's', startTurnId: 'report', currentTurnId: 'now', currentContent,
      }), { goal: [], open: [], evidence: [] },
      `同轮撤回应关闭旧段：${cancellation} → ${currentContent}`);
    }

    const nextTurn = [
      ...original,
      event('cancel', 4, 'user_message', 'cancel', { content: cancellation }),
      event('cancel-done', 5, 'turn_completed', 'cancel', { finishReason: 'stop' }),
    ];
    for (const currentContent of ['继续处理', '继续英文季度报告']) {
      assert.deepEqual(collectTaskState({
        events: nextTurn, sessionId: 's', startTurnId: 'cancel', currentTurnId: 'now', currentContent,
      }), { goal: [], open: [], evidence: [] },
      `纯撤回不得成为待执行目标或穿透恢复旧任务：${cancellation} → ${currentContent}`);
    }
  }

  assert.deepEqual(collectTaskState({
    events: original, sessionId: 's', startTurnId: 'report', currentTurnId: 'now',
    currentContent: '取消英文报告', replyToEventId: 'goal',
  }), { goal: [], open: [], evidence: [] },
  '当前正文明确撤回时，显式引用旧消息也不能恢复旧目标和旧失败');

  const repliedWithdrawal = [
    ...original,
    event('other', 4, 'user_message', 'other', { content: '完成无关任务 B' }),
    event('reply-cancel', 5, 'user_message', 'cancel', {
      content: '取消英文报告', replyTo: { messageId: 'goal' },
    }),
  ];
  assert.deepEqual(collectTaskState({
    events: repliedWithdrawal, sessionId: 's', startTurnId: 'other',
    currentTurnId: 'now', currentContent: '核对英文报告', replyToEventId: 'goal',
  }), { goal: [], open: [], evidence: [] },
  '显式回复旧消息的撤回应关闭被引用段，不能误撤当前段或继续恢复旧失败');

  for (const productGoal of [
    '停止英文报告自动发送',
    '取消订单超时关闭功能',
    '取消导出按钮的禁用状态',
    '停止英文报告，然后继续中文日报',
    '停止同步用户任务',
    '取消创建新项目',
    '停止执行定时任务',
    '取消清理历史任务',
    '停止迁移项目',
    '停止自动发送周报的需求',
    '取消导出按钮禁用状态的需求',
    '取消订单超时关闭功能任务',
    '停止英文报告自动发送任务',
    '停止历史任务清理',
    '停止用户任务同步',
    '停止项目迁移',
    '取消新项目创建',
    '停止迁移项目数据',
    '取消当前项目的发布任务',
    '停止现有工作流中的构建任务',
    '停止当前迭代的发布任务',
    '取消现有流程中的构建任务',
    '停止当前分支的部署任务',
    "Stop the current sprint's release task.",
    "Cancel the existing pipeline's build task.",
  ]) {
    const productEvents = [
      event('product-goal', 1, 'user_message', 'product', { content: productGoal }),
      event('product-fail', 2, 'tool_result', 'product', {
        toolName: 'run_shell', ok: false, summary: 'TaskError: 产品任务失败',
        output: { exitCode: 1, stderr: 'TaskError: 产品任务失败' },
      }),
      event('product-done', 3, 'turn_completed', 'product', { finishReason: 'stop' }),
    ];
    const recovered = collectTaskState({
      events: productEvents, sessionId: 's', startTurnId: 'product',
      currentTurnId: 'now', currentContent: '继续处理',
    });
    assert.deepEqual(recovered.goal, ['用户要求：' + productGoal],
      `产品任务不能因句首撤回词被误当成纯撤回：${productGoal}`);
    assert.deepEqual(recovered.evidence,
      ['失败：run_shell：退出码 1：TaskError: 产品任务失败']);
  }

  for (const cancellation of [
    '停止刚才的测试任务',
    '取消当前测试任务',
    '停止当前构建任务',
    '取消这个配置任务',
    '停止当前测试任务吧',
    '取消刚才的测试任务吧',
    '停止当前测试任务，不再继续',
    '停止当前测试任务，不要继续了',
    '不再继续当前任务',
    '不继续当前任务了',
    '不做这个项目了',
    '停掉当前测试任务',
    '结束当前测试任务了',
    '停止当前这个跨平台回归验证性能分析和部署准备测试任务',
    '请帮我取消当前测试任务',
    '暂时不做当前测试任务了',
    '把当前测试任务停掉',
    '这个测试任务不做了',
    '当前需求不用继续了',
    '当前项目暂时不做了',
    '停止上面的测试任务',
    '停止刚刚的测试任务',
    '停止当前测试任务，不用继续了',
    '取消当前测试任务，不再做',
    '不再推进当前目标',
    '这个工作先停一下',
    'Stop the current test task.',
    'Do not continue the current build task.',
    '停止当前项目的工作',
    '停止当前任务的开发',
    '停止当前目标的工作',
    '停止当前测试任务中的工作',
    '停止当前正在进行的测试任务',
    '停止当前正在运行中的测试任务',
    '停止当前项目中的开发工作',
    '停止当前任务中的开发工作',
    '停止当前所有未完成的工作',
    '停止当前测试任务，然后取消',
  ]) {
    const events = [
      event('run-goal', 1, 'user_message', 'run', { content: '运行测试并修复失败' }),
      event('run-fail', 2, 'tool_result', 'run', {
        toolName: 'run_shell', ok: false, summary: 'TestError: 测试失败',
        output: { exitCode: 1, stderr: 'TestError: 测试失败' },
      }),
      event('run-done', 3, 'turn_completed', 'run', { finishReason: 'stop' }),
      event('meta-cancel', 4, 'user_message', 'cancel', { content: cancellation }),
      event('meta-cancel-done', 5, 'turn_completed', 'cancel', { finishReason: 'stop' }),
    ];
    assert.deepEqual(collectTaskState({
      events, sessionId: 's', startTurnId: 'run', currentTurnId: 'now', currentContent: '继续处理',
    }), { goal: [], open: [], evidence: [] },
    `明确撤回当前测试/构建/配置任务时必须关闭旧段：${cancellation}`);
    assert.deepEqual(collectTaskState({
      events, sessionId: 's', startTurnId: 'run', currentTurnId: 'now',
      currentContent: '核对旧任务', replyToEventId: 'run-goal',
    }), { goal: [], open: [], evidence: [] },
    `明确元任务撤回后显式引用旧消息也不得恢复失败：${cancellation}`);

    const sameTurnEvents = [
      event('same-goal', 1, 'user_message', 'same', { content: '运行测试并修复失败' }),
      event('same-cancel', 2, 'turn_instruction', 'same', { content: cancellation }),
      event('same-fail', 3, 'tool_result', 'same', {
        toolName: 'run_shell', ok: false, summary: 'TestError: 同轮测试失败',
        output: { exitCode: 1, stderr: 'TestError: 同轮测试失败' },
      }),
      event('same-done', 4, 'turn_completed', 'same', { finishReason: 'stop' }),
    ];
    assert.deepEqual(collectTaskState({
      events: sameTurnEvents, sessionId: 's', startTurnId: 'same',
      currentTurnId: 'now', currentContent: '继续处理',
    }), { goal: [], open: [], evidence: [] },
    `同轮 turn_instruction 明确撤回时必须关闭旧段：${cancellation}`);
  }

  for (const redirected of [
    '停止当前测试任务，然后处理日志',
    '停止当前测试任务，然后恢复服务',
    '停止当前测试任务，然后关闭服务',
    '停止当前测试任务再处理日志',
    'Stop the current test task. Process logs.',
    'Stop the current test task and then process logs.',
  ]) {
    const events = [
      event('redirect-goal', 1, 'user_message', 'redirect', { content: '运行测试并修复失败' }),
      event('redirect-fail', 2, 'tool_result', 'redirect', {
        toolName: 'run_shell', ok: false, summary: 'TestError: 旧测试失败',
        output: { exitCode: 1, stderr: 'TestError: 旧测试失败' },
      }),
      event('redirect-cancel', 3, 'turn_instruction', 'redirect', { content: redirected }),
      event('redirect-done', 4, 'turn_completed', 'redirect', { finishReason: 'stop' }),
    ];
    const state = collectTaskState({
      events, sessionId: 's', startTurnId: 'redirect', currentTurnId: 'now', currentContent: '继续处理',
    });
    assert.deepEqual(state.goal, ['用户要求：' + redirected],
      `撤回后接新动作应开启独立业务段：${redirected}`);
    assert.deepEqual(state.evidence, [],
      `撤回后接新动作不得恢复旧失败：${redirected}`);
  }

  const lateResultEvents = [
    event('late-goal', 1, 'user_message', 'late', { content: '运行测试并修复失败' }),
    event('late-call', 2, 'tool_call', 'late', {
      callId: 'old-test', toolName: 'run_shell', args: { command: 'npm test' },
    }),
    event('late-cancel', 3, 'turn_instruction', 'late', {
      content: '停止当前测试任务，然后处理日志',
    }),
    event('late-old-fail', 4, 'tool_result', 'late', {
      callId: 'old-test', toolName: 'run_shell', ok: false, summary: 'OldTestError: 旧测试失败',
      output: { exitCode: 1, stderr: 'OldTestError: 旧测试失败' },
    }),
    event('late-new-call', 5, 'tool_call', 'late', {
      callId: 'new-log', toolName: 'run_shell', args: { command: 'cat app.log' },
    }),
    event('late-new-fail', 6, 'tool_result', 'late', {
      callId: 'new-log', toolName: 'run_shell', ok: false, summary: 'NewLogError: 新任务失败',
      output: { exitCode: 2, stderr: 'NewLogError: 新任务失败' },
    }),
    event('late-done', 7, 'turn_completed', 'late', { finishReason: 'stop' }),
  ];
  const lateState = collectTaskState({
    events: lateResultEvents, sessionId: 's', startTurnId: 'late',
    currentTurnId: 'now', currentContent: '继续处理',
  });
  assert.deepEqual(lateState.goal, ['用户要求：停止当前测试任务，然后处理日志']);
  assert.deepEqual(lateState.evidence, ['失败：run_shell：退出码 2：NewLogError: 新任务失败'],
    '重定向后晚到的旧 callId 结果必须归回旧段，不能污染新任务失败证据');
});

test('迟到 turn_instruction 按轮次归回原段且不覆盖当前业务段映射', () => {
  const event = (id, seq, type, turnId, payload = {}) => ({
    id, sessionId: 's', seq, role: type === 'user_message' ? 'user' : 'system',
    type, payload: { turnId, ...payload }, createdAt: '2026-12-30T00:00:00.000Z',
  });
  const events = [
    event('a-user', 1, 'user_message', 'task-a', { content: '完成 A' }),
    event('a-done', 2, 'turn_completed', 'task-a', { finishReason: 'stop' }),
    event('b-user', 3, 'user_message', 'task-b', { content: '完成 B' }),
    event('a-late', 4, 'turn_instruction', 'task-a', { content: 'A 的新增约束' }),
    event('b-done', 5, 'turn_completed', 'task-b', { finishReason: 'stop' }),
  ];
  assert.deepEqual(collectTaskState({
    events, sessionId: 's', startTurnId: 'task-b', currentTurnId: 'now', currentContent: '继续处理',
  }).goal, ['用户要求：完成 B'],
  '投影窗口已越过 A 起点时，迟到的 A 指令不得落入当前 B 段');
  const additiveLate = events.map(item => item.id === 'a-late'
    ? { ...item, payload: { ...item.payload, content: '补充 A 的约束' } } : item);
  assert.deepEqual(collectTaskState({
    events: additiveLate, sessionId: 's', startTurnId: 'task-b',
    currentTurnId: 'now', currentContent: '继续处理',
  }).goal, ['用户要求：完成 B'],
  '即使迟到指令看起来像补充要求，已知历史轮次仍不得污染当前段');
  assert.deepEqual(collectTaskState({
    events: events.slice(2), sessionId: 's', startTurnId: 'task-b',
    currentTurnId: 'now', currentContent: '继续处理',
  }).goal, ['用户要求：完成 B'],
  '旧轮次起始事件已被窗口裁掉时，外来补充指令仍不得挂到当前段');
  assert.deepEqual(collectTaskState({
    events, sessionId: 's', startTurnId: 'task-b', currentTurnId: 'now',
    currentContent: '核对 A 的约束', replyToEventId: 'a-user',
  }).goal, ['用户要求：完成 A', '用户要求：A 的新增约束'],
  '显式回查 A 时，迟到的 A 指令应归回 A 而不是覆盖 A 的轮次映射');
});

test('任务状态补缺按完整业务段恢复，显式引用不会带入后续任务', () => {
  const event = (id, seq, type, turnId, payload = {}) => ({
    id, sessionId: 's', seq, role: type === 'user_message' ? 'user' : 'system',
    type, payload: { turnId, ...payload }, createdAt: '2026-12-30T00:00:00.000Z',
  });
  const events = [
    event('a-user', 1, 'user_message', 'task-a', { content: '完成任务 A' }),
    event('a-fail', 2, 'tool_result', 'task-a', {
      toolName: 'run_shell', ok: false, summary: 'AError: 任务 A 失败',
      output: { exitCode: 1, aggregatedOutput: 'AError: 任务 A 失败' },
    }),
    event('a-done', 3, 'turn_completed', 'task-a', { finishReason: 'stop' }),
    event('b-user', 4, 'user_message', 'task-b', { content: '完成任务 B' }),
    event('b-fail', 5, 'tool_result', 'task-b', {
      toolName: 'run_shell', ok: false, summary: 'BError: 任务 B 失败',
      output: { exitCode: 2, aggregatedOutput: 'BError: 任务 B 失败' },
    }),
    event('b-snapshot', 6, 'snapshot_created', 'task-b', { snapshot: { id: 'snap-b' } }),
    event('b-done', 7, 'turn_completed', 'task-b', { finishReason: 'stop' }),
  ];
  const input = {
    events, sessionId: 's', startTurnId: 'task-a', currentTurnId: 'now',
    currentContent: '核对任务 A 的数据来源', replyToEventId: 'a-user',
  };
  const recovered = collectTaskState(input);
  assert.deepEqual(recovered.goal, ['用户要求：完成任务 A']);
  assert.deepEqual(recovered.evidence, ['失败：run_shell：退出码 1：AError: 任务 A 失败']);
  assert.doesNotMatch(JSON.stringify(recovered), /任务 B|BError|snap-b/u,
    '显式引用旧消息时只恢复该消息所在的业务段，不得延伸到后续任务');

  assert.deepEqual(collectTaskState({ ...input, replyToEventId: 'missing-event' }),
    { goal: [], open: [], evidence: [] }, '显式引用无法解析时不得退回到当前旧任务');

  const beforeCandidateAnchor = collectTaskState({
    events, sessionId: 's', startTurnId: 'task-b', currentTurnId: 'now',
    currentContent: '核对任务 A 的数据来源', replyToEventId: 'a-user',
  });
  assert.deepEqual(beforeCandidateAnchor.goal, ['用户要求：完成任务 A']);
  assert.deepEqual(beforeCandidateAnchor.evidence,
    ['失败：run_shell：退出码 1：AError: 任务 A 失败']);
  assert.doesNotMatch(JSON.stringify(beforeCandidateAnchor), /任务 B|BError|snap-b/u,
    '显式引用的目标早于候选账本起点时，也应解析到被引用事件自己的业务段');

  const replyChain = [
    ...events.slice(0, 3),
    event('c-user', 4, 'user_message', 'task-c', {
      content: '核对任务 A 的数据来源', replyTo: { messageId: 'a-user' },
    }),
    event('c-done', 5, 'turn_completed', 'task-c', { finishReason: 'stop' }),
  ];
  const chained = collectTaskState({
    events: replyChain, sessionId: 's', startTurnId: 'task-a', currentTurnId: 'later',
    currentContent: '继续处理', replyToMessageId: undefined,
  });
  assert.deepEqual(chained.goal, ['用户要求：完成任务 A', '用户要求：核对任务 A 的数据来源'],
    '历史 user_message 的显式引用必须在下一轮仍归属于被引用业务段');

  const lateEvidence = [
    event('late-a-user', 1, 'user_message', 'task-a', { content: '完成迟到证据任务 A' }),
    event('late-b-user', 2, 'user_message', 'task-b', { content: '完成无关任务 B' }),
    event('late-a-fail', 3, 'tool_result', 'task-a', {
      toolName: 'run_shell', ok: false, summary: 'LateAError: A 晚到失败', output: { exitCode: 4 },
    }),
    event('late-a-snapshot', 4, 'snapshot_created', 'task-a', { snapshot: { id: 'snap-late-a' } }),
    { id: 'unknown-snapshot', sessionId: 's', seq: 5, type: 'snapshot_created',
      payload: { snapshot: { id: 'snap-unknown' } } },
    event('late-b-done', 6, 'turn_completed', 'task-b', { finishReason: 'stop' }),
  ];
  const recoveredLate = collectTaskState({
    events: lateEvidence, sessionId: 's', startTurnId: 'task-a', currentTurnId: 'later',
    currentContent: '核对任务 A 的迟到证据', replyToEventId: 'late-a-user',
  });
  assert.deepEqual(recoveredLate.goal, ['用户要求：完成迟到证据任务 A']);
  assert.deepEqual(recoveredLate.evidence, [
    '失败：run_shell：退出码 4：LateAError: A 晚到失败',
    '最近快照 snap-late-a',
  ], '明确归属旧轮次的晚到事件应随被引用旧段恢复');
  assert.doesNotMatch(JSON.stringify(recoveredLate), /任务 B|snap-unknown/u,
    '其他任务或归属未知的事件不得落入被恢复段');

  const taskAliasEvents = [
    event('alias-a-user', 1, 'user_message', 'task-a', { content: '完成任务 A' }),
    { id: 'alias-discard', sessionId: 's', seq: 2, type: 'task_discarded',
      payload: { task: { id: 'worker-a', parentTurnId: 'task-a', status: 'discarded' } } },
    event('alias-b-user', 3, 'user_message', 'task-b', { content: '完成任务 B' }),
    { id: 'alias-checkpoint', sessionId: 's', seq: 4, type: 'checkpoint_created',
      payload: { turnId: 'worker-a', checkpoint: { id: 'check-worker-a', files: [] } } },
    { id: 'alias-unknown', sessionId: 's', seq: 5, type: 'checkpoint_created',
      payload: { turnId: 'unmapped-worker', checkpoint: { id: 'check-unknown', files: [] } } },
  ];
  const aliasRecovered = collectTaskState({
    events: taskAliasEvents, sessionId: 's', startTurnId: 'task-a', currentTurnId: 'now',
    currentContent: '核对任务 A', replyToEventId: 'alias-a-user',
  });
  assert.deepEqual(aliasRecovered.goal, ['用户要求：完成任务 A']);
  assert.deepEqual(aliasRecovered.evidence, ['最近检查点 check-worker-a'],
    '后台任务 ID 经父轮次显式映射后可回查检查点，未知 taskId 仍不得猜测归属');

  const earlyTaskEvent = [
    { id: 'ghost-first', sessionId: 's', seq: 1, type: 'snapshot_created',
      payload: { turnId: 'unmapped-before-all', snapshot: { id: 'snap-ghost', filePath: '' } } },
    event('early-a-user', 2, 'user_message', 'task-a', { content: '完成任务 A' }),
    { id: 'early-checkpoint', sessionId: 's', seq: 3, type: 'checkpoint_created',
      payload: { turnId: 'early-worker-a', checkpoint: { id: 'check-early-a', files: [] } } },
    event('early-b-user', 4, 'user_message', 'task-b', { content: '完成任务 B' }),
    { id: 'late-task-map', sessionId: 's', seq: 5, type: 'task_completed',
      payload: { turnId: 'task-a', task: {
        id: 'early-worker-a', parentTurnId: 'task-a', status: 'completed', summary: '完成',
      } } },
    event('early-b-done', 6, 'turn_completed', 'task-b', { finishReason: 'stop' }),
  ];
  const earlyRecovered = collectTaskState({
    events: earlyTaskEvent, sessionId: 's', startTurnId: 'task-a', currentTurnId: 'now',
    currentContent: '核对任务 A', replyToEventId: 'early-a-user',
  });
  assert.deepEqual(earlyRecovered.goal, ['用户要求：完成任务 A']);
  assert.deepEqual(earlyRecovered.evidence, ['最近检查点 check-early-a'],
    'taskId 映射晚于检查点到达时应通过全历史预扫描归回；首个未知事件不得建立假业务段');
  assert.doesNotMatch(JSON.stringify(earlyRecovered), /snap-ghost/u);
});

test('任务状态补缺隔离工作流与晚到后台事件，并保留可恢复重试', () => {
  const event = (id, seq, type, turnId, payload = {}) => ({
    id, sessionId: 's', seq, role: type === 'user_message' ? 'user' : 'system',
    type, payload: { turnId, ...payload }, createdAt: '2026-12-30T00:00:00.000Z',
  });
  const workflow = status => ({
    sessionId: 's', turnId: 'old-wf', workspaceId: 'w', status, currentPhase: status,
    round: 1, planVersion: 1, stages: [], reviews: [{
      round: 1, planVersion: 1, passed: false,
      issues: [{ severity: 'major', id: 'old-wf-issue', summary: '旧工作流问题' }],
    }],
  });
  const workflowEvents = [
    event('wf-user', 1, 'user_message', 'old-wf', { content: '写旧英文报告' }),
    event('wf-fail', 2, 'tool_result', 'old-wf', {
      toolName: 'run_shell', ok: false, summary: '旧工作流失败', output: { exitCode: 1 },
    }),
    event('wf-done', 3, 'turn_completed', 'old-wf', { finishReason: 'stop' }),
    event('new-user', 4, 'user_message', 'new-chat', { content: '写中文日报' }),
    event('new-fail', 5, 'tool_result', 'new-chat', {
      toolName: 'run_shell', ok: false, summary: '中文日报校验失败', output: { exitCode: 2 },
    }),
    event('new-done', 6, 'turn_completed', 'new-chat', { finishReason: 'stop' }),
  ];
  for (const status of ['completed', 'cancelled', 'halted']) {
    const recovered = collectTaskState({
      events: workflowEvents, sessionId: 's', startTurnId: 'old-wf', currentTurnId: 'now',
      currentContent: '继续中文日报', workflow: workflow(status),
    });
    assert.deepEqual(recovered.goal, ['用户要求：写中文日报'], `${status} 工作流不得阻断后续普通任务`);
    assert.deepEqual(recovered.open, [], `${status} 工作流的旧问题不得混入新任务`);
    assert.deepEqual(recovered.evidence, ['失败：run_shell：退出码 2：中文日报校验失败']);
  }
  const anchorPruned = collectTaskState({
    events: workflowEvents.slice(3), sessionId: 's', startTurnId: 'old-wf', currentTurnId: 'now',
    currentContent: '继续中文日报', workflow: workflow('completed'),
  });
  assert.deepEqual(anchorPruned.goal, ['用户要求：写中文日报'],
    '旧工作流锚点已不在投影窗口时，后续新任务仍应能从自己的首条要求恢复');
  for (const haltReason of ['user_rejected', 'plan_changed']) {
    assert.deepEqual(collectTaskState({
      events: workflowEvents.slice(0, 3), sessionId: 's', startTurnId: 'old-wf', currentTurnId: 'now',
      currentContent: '继续处理', workflow: { ...workflow('halted'), haltReason },
    }), { goal: [], open: [], evidence: [] }, `${haltReason} 必须关闭旧工作流恢复`);
  }
  assert.deepEqual(collectTaskState({
    events: workflowEvents.slice(0, 3), sessionId: 's', startTurnId: 'old-wf', currentTurnId: 'now',
    currentContent: '写一份完全无关的采购方案', workflow: workflow('implementing'),
  }), { goal: [], open: [], evidence: [] },
  '活动工作流本身不能绕过当前正文归属；明确的新目标不得带入旧任务和旧待办');
  assert.deepEqual(collectTaskState({
    events: [], sessionId: 's', startTurnId: 'old-wf', currentTurnId: 'now',
    currentContent: '写一份采购方案', workflow: workflow('implementing'),
  }), { goal: [], open: [], evidence: [] },
  '事件投影窗口为空时，无关新目标同样不得仅凭活动工作流回填旧待办');
  assert.deepEqual(collectTaskState({
    events: [], sessionId: 's', startTurnId: 'old-wf', currentTurnId: 'now',
    currentContent: '继续处理报销单', workflow: workflow('implementing'),
  }), { goal: [], open: [], evidence: [] },
  '事件投影窗口为空时，续发词加无关业务对象仍不能证明归属旧工作流');
  const continuedWorkflow = collectTaskState({
    events: workflowEvents.slice(0, 3), sessionId: 's', startTurnId: 'old-wf', currentTurnId: 'now',
    currentContent: '继续处理刚才失败的阶段', workflow: workflow('implementing'),
  });
  assert.match(continuedWorkflow.goal[0], /写旧英文报告/u);
  assert.match(continuedWorkflow.open.join('\n'), /old-wf-issue/u);
  assert.deepEqual(continuedWorkflow.evidence, ['失败：run_shell：退出码 1：旧工作流失败']);
  assert.match(collectTaskState({
    events: [], sessionId: 's', startTurnId: 'old-wf', currentTurnId: 'now',
    currentContent: '继续处理刚才失败的阶段', workflow: workflow('implementing'),
  }).open.join('\n'), /old-wf-issue|工作流当前阶段/u,
  '事件投影窗口为空但正文明确续做时仍可恢复活动工作流待办');

  const closedThenContinuingTask = workflowEvents.map(item => item.id === 'new-user'
    ? { ...item, payload: { ...item.payload, content: '继续处理另一个项目的中文日报' } } : item);
  const separateTask = collectTaskState({
    events: closedThenContinuingTask, sessionId: 's', startTurnId: 'old-wf',
    currentTurnId: 'now', currentContent: '继续整理中文日报，核对数据来源', workflow: workflow('completed'),
  });
  assert.deepEqual(separateTask.goal, ['用户要求：继续处理另一个项目的中文日报'],
    '终态工作流后的首句即使含续发词，也应建立新业务段');
  assert.deepEqual(separateTask.evidence, ['失败：run_shell：退出码 2：中文日报校验失败']);

  const attemptWorkflow = {
    ...workflow('halted'), haltReason: 'repeated_error', planVersion: 2, stages: [
      { attemptId: 'old-attempt', id: 'old-stage', phase: 'fixing', role: 'backend', round: 1,
        harnessId: 'codex', modelId: 'mock', status: 'failed', summary: '旧尝试失败' },
      { attemptId: 'current-attempt', id: 'current-stage', phase: 'fixing', role: 'backend', round: 2,
        harnessId: 'codex', modelId: 'mock', status: 'failed', summary: '当前尝试失败' },
    ],
  };
  assert.deepEqual(collectTaskState({
    events: [], sessionId: 's', startTurnId: 'old-wf', workflow: attemptWorkflow,
  }).open, ['阶段失败 fixing/backend 第 2 轮（current-stage）：当前尝试失败'],
  '只恢复当前执行尝试的失败，不得带回旧 attempt');
  const planScopedWorkflow = {
    ...workflow('halted'), haltReason: 'repeated_error', planVersion: 2,
    planApproval: { version: 2, digest: 'current-plan', approvedAt: '2026-12-30T00:10:00.000Z' },
    stages: [
      { attemptId: 'same-attempt', id: 'old-plan-stage', phase: 'fixing', role: 'backend', round: 1,
        harnessId: 'codex', modelId: 'mock', status: 'failed', summary: '旧计划失败',
        finishedAt: '2026-12-30T00:05:00.000Z' },
      { attemptId: 'same-attempt', id: 'current-plan-stage', phase: 'fixing', role: 'frontend', round: 2,
        harnessId: 'codex', modelId: 'mock', status: 'failed', summary: '当前计划失败',
        finishedAt: '2026-12-30T00:15:00.000Z' },
      { attemptId: 'same-attempt', id: 'unknown-time-stage', phase: 'fixing', role: 'reviewer', round: 3,
        harnessId: 'codex', modelId: 'mock', status: 'failed', summary: '无时间归属' },
    ],
  };
  assert.deepEqual(collectTaskState({
    events: [], sessionId: 's', startTurnId: 'old-wf', workflow: planScopedWorkflow,
  }).open, ['阶段失败 fixing/frontend 第 2 轮（current-plan-stage）：当前计划失败'],
  '同一执行尝试跨计划改版时，只恢复当前计划批准后的已知阶段');

  const revisedWithoutApproval = {
    ...workflow('halted'), haltReason: 'repeated_error', planVersion: 2, stages: [
      { attemptId: 'same-attempt', id: 'plan-v1', phase: 'planning', role: 'planner', round: 1,
        harnessId: 'codex', modelId: 'mock', status: 'completed', summary: '旧规划',
        reuseEvidence: { contractDigest: 'plan-v1' } },
      { attemptId: 'same-attempt', id: 'old-backend', phase: 'implementing', role: 'backend', round: 2,
        harnessId: 'codex', modelId: 'mock', status: 'failed', summary: '旧规划失败' },
      { attemptId: 'same-attempt', id: 'plan-v2', phase: 'planning', role: 'planner', round: 3,
        harnessId: 'codex', modelId: 'mock', status: 'completed', summary: '当前规划',
        reuseEvidence: { contractDigest: 'plan-v2' } },
      { attemptId: 'same-attempt', id: 'current-frontend', phase: 'fixing', role: 'frontend', round: 4,
        harnessId: 'codex', modelId: 'mock', status: 'failed', summary: '当前规划失败' },
    ],
  };
  assert.deepEqual(collectTaskState({
    events: [], sessionId: 's', startTurnId: 'old-wf', workflow: revisedWithoutApproval,
  }).open, ['阶段失败 fixing/frontend 第 4 轮（current-frontend）：当前规划失败'],
  '缺少 planApproval 时也必须以最新完成规划为边界，不能混入同 attempt 的旧计划失败');

  const rerunSamePlan = {
    ...workflow('halted'), haltReason: 'repeated_error', planVersion: 1, stages: [
      { attemptId: 'same-attempt', id: 'plan-run-1', phase: 'planning', role: 'planner', round: 1,
        harnessId: 'codex', modelId: 'mock', status: 'completed', summary: '第一轮规划',
        reuseEvidence: { contractDigest: 'same-plan' } },
      { attemptId: 'same-attempt', id: 'backend-failure', phase: 'implementing', role: 'backend', round: 2,
        harnessId: 'codex', modelId: 'mock', status: 'failed', summary: '同一计划真实失败' },
      { attemptId: 'same-attempt', id: 'plan-run-2', phase: 'planning', role: 'planner', round: 3,
        harnessId: 'codex', modelId: 'mock', status: 'completed', summary: '同一计划重跑',
        reuseEvidence: { contractDigest: 'same-plan' } },
      { attemptId: 'same-attempt', id: 'frontend-failure', phase: 'fixing', role: 'frontend', round: 4,
        harnessId: 'codex', modelId: 'mock', status: 'failed', summary: '当前前端失败' },
    ],
  };
  assert.deepEqual(collectTaskState({
    events: [], sessionId: 's', startTurnId: 'old-wf', workflow: rerunSamePlan,
  }).open, [
    '审测待核对 old-wf-issue 旧工作流问题',
    '阶段失败 implementing/backend 第 2 轮（backend-failure）：同一计划真实失败',
    '阶段失败 fixing/frontend 第 4 轮（frontend-failure）：当前前端失败',
  ], '相同计划摘要的手动重跑不隔离同一计划内仍有效的失败与审测问题');

  const crossAttemptSamePlan = {
    ...workflow('halted'), haltReason: 'repeated_error', planVersion: 1, round: 2,
    reviews: [{
      round: 1, planVersion: 1, passed: false, summary: '同计划审测未通过',
      issues: [{ severity: 'major', id: 'review-1', summary: '审测问题仍需核对' }],
      finishedAt: '2026-12-30T00:06:30.000Z',
    }],
    stages: [
      { attemptId: 'attempt-one', id: 'plan-one', phase: 'planning', role: 'planner', round: 1,
        harnessId: 'codex', modelId: 'mock', status: 'completed', summary: '首次规划',
        finishedAt: '2026-12-30T00:01:00.000Z', reuseEvidence: { contractDigest: 'same-plan' } },
      { attemptId: 'attempt-one', id: 'backend-one', phase: 'implementing', role: 'backend', round: 1,
        harnessId: 'codex', modelId: 'mock', status: 'failed', summary: '旧 attempt 后端失败',
        finishedAt: '2026-12-30T00:06:00.000Z' },
      { attemptId: 'attempt-two', id: 'plan-two', phase: 'planning', role: 'planner', round: 2,
        harnessId: 'codex', modelId: 'mock', status: 'completed', summary: '同计划手动重跑',
        finishedAt: '2026-12-30T00:07:00.000Z', reuseEvidence: { contractDigest: 'same-plan' } },
    ],
  };
  assert.deepEqual(collectTaskState({
    events: [], sessionId: 's', startTurnId: 'old-wf', workflow: crossAttemptSamePlan,
  }).open, [
    '审测待核对 review-1 审测问题仍需核对',
    '阶段失败 implementing/backend 第 1 轮（backend-one）：旧 attempt 后端失败',
  ], '新 attempt 重新规划出相同摘要时，旧失败与有效审测问题必须继续保留');

  const crossAttemptChangedPlan = {
    ...crossAttemptSamePlan,
    planVersion: 2,
    stages: [
      ...crossAttemptSamePlan.stages.slice(0, 2),
      { ...crossAttemptSamePlan.stages[2], id: 'plan-revised',
        finishedAt: '2026-12-30T00:09:00.000Z', reuseEvidence: { contractDigest: 'changed-plan' } },
      { attemptId: 'attempt-two', id: 'frontend-two', phase: 'fixing', role: 'frontend', round: 2,
        harnessId: 'codex', modelId: 'mock', status: 'failed', summary: '新计划前端失败',
        finishedAt: '2026-12-30T00:10:00.000Z' },
    ],
  };
  assert.deepEqual(collectTaskState({
    events: [], sessionId: 's', startTurnId: 'old-wf', workflow: crossAttemptChangedPlan,
  }).open, [
    '阶段失败 fixing/frontend 第 2 轮（frontend-two）：新计划前端失败',
  ], '新 attempt 的规划摘要变化后，旧计划的失败与审测问题必须全部隔离');

  const retryEvents = [
    event('retry-user', 1, 'user_message', 'retry', { content: '请修复导入导出并跑回归测试' }),
    event('retry-fail', 2, 'tool_result', 'retry', {
      toolName: 'run_shell', ok: false, summary: 'ImportExportError: 回归失败', output: { exitCode: 1 },
    }),
    event('retry-error', 3, 'turn_error', 'retry', {
      code: 50001, message: '连接中断', interrupted: true, recoverable: true,
    }),
  ];
  const retried = collectTaskState({
    events: retryEvents, sessionId: 's', startTurnId: 'retry', currentTurnId: 'retry-again',
    currentContent: '请修复导入导出并跑回归测试',
  });
  assert.deepEqual(retried.goal, ['用户要求：请修复导入导出并跑回归测试']);
  assert.deepEqual(retried.evidence, ['失败：run_shell：退出码 1：ImportExportError: 回归失败']);
  assert.deepEqual(collectTaskState({
    events: retryEvents, sessionId: 's', startTurnId: 'retry', currentTurnId: 'other',
    currentContent: '写一份采购方案',
  }), { goal: [], open: [], evidence: [] }, '可恢复错误后的无关新目标仍按新任务处理');
  const modernRetry = [
    retryEvents[0], retryEvents[1],
    event('modern-error', 3, 'turn_error', 'retry', {
      code: 50001, message: '引擎未执行', outcomeStatus: 'failed', recoveryMode: 'retry_original',
      confirmedZeroExecution: true, sideEffectsObserved: false,
    }),
  ];
  assert.deepEqual(collectTaskState({
    events: modernRetry, sessionId: 's', startTurnId: 'retry', currentTurnId: 'retry-again',
    currentContent: '请修复导入导出并跑回归测试',
  }).evidence, ['失败：run_shell：退出码 1：ImportExportError: 回归失败'],
  '现代 recoveryMode 与零执行证据也应允许原样重试');
  for (const payload of [
    { outcomeStatus: 'outcome_unknown', recoverable: true },
    { sideEffectsObserved: true, recoverable: true },
    { recoveryMode: 'resume_or_inspect', recoverable: true },
    { recoveryMode: 'fix_config', recoverable: true },
  ]) {
    const unsafeRetry = [
      retryEvents[0], retryEvents[1],
      event('unsafe-error', 3, 'turn_error', 'retry', { code: 50001, message: '结果待核对', ...payload }),
    ];
    assert.deepEqual(collectTaskState({
      events: unsafeRetry, sessionId: 's', startTurnId: 'retry', currentTurnId: 'retry-again',
      currentContent: '请修复导入导出并跑回归测试',
    }), { goal: [], open: [], evidence: [] },
    `未知结果、已有副作用或仅可核对时不得当成安全重放：${JSON.stringify(payload)}`);
    assert.deepEqual(collectTaskState({
      events: unsafeRetry, sessionId: 's', startTurnId: 'retry', currentTurnId: 'inspect',
      currentContent: '继续核对刚才的失败',
    }).evidence, ['失败：run_shell：退出码 1：ImportExportError: 回归失败'],
    '结果待核对时仍允许显式续接上下文，但不能自动判定原样重发安全');
  }

  const abortedRetry = [
    retryEvents[0], retryEvents[1],
    event('aborted-turn', 3, 'turn_completed', 'retry', { finishReason: 'aborted' }),
  ];
  assert.deepEqual(collectTaskState({
    events: abortedRetry, sessionId: 's', startTurnId: 'retry', currentTurnId: 'retry-again',
    currentContent: '请修复导入导出并跑回归测试',
  }).evidence, ['失败：run_shell：退出码 1：ImportExportError: 回归失败'],
  '被中止的轮次原样重发时应恢复原任务');
  for (const signalEvent of [
    event('signal-error', 1, 'turn_error', 'retry', { code: 50001, message: '错误' }),
    event('signal-modern-error', 1, 'turn_error', 'retry', {
      code: 50001, message: '结果未知', outcomeStatus: 'outcome_unknown',
    }),
    event('signal-aborted', 1, 'turn_completed', 'retry', { finishReason: 'aborted' }),
    event('signal-workers', 1, 'turn_completed', 'retry', { finishReason: 'stop', awaitingWorkers: true }),
    event('signal-worker-fail', 1, 'task_completed', 'retry', {
      task: { id: 'task-1', parentTurnId: 'retry', status: 'failed', summary: 'Worker 失败' },
    }),
  ]) {
    assert.equal(isTaskStateRecoverySignal(signalEvent), true,
      `断开后续接时应识别恢复边界：${signalEvent.id}`);
  }
  assert.equal(isTaskStateRecoverySignal(
    event('signal-stop', 1, 'turn_completed', 'retry', { finishReason: 'stop' }),
  ), false, '普通完成不得单独打开任务状态恢复');
  assert.equal(isTaskStateRecoverySignal(
    event('signal-worker-ok', 1, 'task_completed', 'retry', {
      task: { id: 'task-1', parentTurnId: 'retry', status: 'completed', summary: 'Worker 完成' },
    }),
  ), false, '后台 Worker 成功本身不得把业务任务判定为需恢复');

  const delayedWorker = [
    event('worker-new', 1, 'user_message', 'chat-b', { content: '完成任务 B' }),
    event('old-worker', 2, 'task_completed', 'chat-a', {
      task: { id: 'task-a', parentTurnId: 'chat-a', status: 'completed' },
    }),
    event('worker-snapshot', 3, 'snapshot_created', 'chat-a', { snapshot: { id: 'snap-a' } }),
    event('follow-same-turn', 4, 'user_message', 'chat-b', { content: '补充数据来源约束' }),
    event('worker-fail', 5, 'tool_result', 'chat-b', {
      toolName: 'run_shell', ok: false, summary: 'BError: 中文日报失败', output: { exitCode: 3 },
    }),
    event('worker-done', 6, 'turn_completed', 'chat-b', { finishReason: 'stop' }),
  ];
  const current = collectTaskState({
    events: delayedWorker, sessionId: 's', startTurnId: 'chat-b', currentTurnId: 'now',
    currentContent: '继续',
  });
  assert.match(current.goal.join('\n'), /完成任务 B|补充数据来源约束/u,
    '旧轮次晚到的后台完成事件不得切断当前业务段');
  assert.doesNotMatch(JSON.stringify(current), /snap-a/u,
    '带有旧轮次标记的晚到快照不得进入当前任务');
  assert.deepEqual(current.evidence, ['失败：run_shell：退出码 3：BError: 中文日报失败']);

  const rawWorkerEvents = [
    event('raw-user-a', 1, 'user_message', 'chat-a', { content: '完成原始任务 A' }),
    { id: 'raw-discard-a', sessionId: 's', seq: 2, type: 'task_discarded',
      payload: { task: { id: 'raw-worker-a', parentTurnId: 'chat-a', status: 'discarded' } } },
    event('raw-user-b', 3, 'user_message', 'chat-b', { content: '完成无关任务 B' }),
    { id: 'raw-check-a', sessionId: 's', seq: 4, type: 'checkpoint_created',
      payload: { turnId: 'raw-worker-a', checkpoint: { id: 'check-raw-a', files: [] } } },
    event('raw-late-fail', 5, 'tool_result', 'chat-a', {
      toolName: 'run_shell', ok: false, summary: 'RawWorkerAError: 晚到失败', output: { exitCode: 5 },
    }),
    { id: 'raw-unknown', sessionId: 's', seq: 6, type: 'snapshot_created',
      payload: { snapshot: { id: 'snap-raw-unknown', filePath: '' } } },
    event('raw-done-b', 7, 'turn_completed', 'chat-b', { finishReason: 'stop' }),
  ];
  const rawRecovered = collectTaskState({
    events: rawWorkerEvents, sessionId: 's', startTurnId: 'chat-a', currentTurnId: 'now',
    currentContent: '核对任务 A', replyToEventId: 'raw-user-a',
  });
  assert.deepEqual(rawRecovered.goal, ['用户要求：完成原始任务 A']);
  assert.deepEqual(rawRecovered.evidence, [
    '失败：run_shell：退出码 5：RawWorkerAError: 晚到失败',
    '最近检查点 check-raw-a',
  ], '原始 task_discarded 应通过 parentTurnId 与 taskId 归属旧轮次，未知事件仍须忽略');

  const failedWorkerEvents = [
    event('failed-worker-user', 1, 'user_message', 'chat-a', { content: '修复支付并跑回归' }),
    event('failed-worker-main-done', 2, 'turn_completed', 'chat-a', { finishReason: 'stop' }),
    event('failed-worker-task', 3, 'task_completed', 'chat-a', {
      task: {
        id: 'failed-worker', parentTurnId: 'chat-a', role: 'backend', status: 'failed',
        errorMessage: 'AssertionError: expected 200 got 500', summary: '支付接口检查失败',
      },
    }),
  ];
  const failedWorkerState = collectTaskState({
    events: failedWorkerEvents, sessionId: 's', startTurnId: 'chat-a', currentTurnId: 'now',
    currentContent: '继续处理刚才的失败',
  });
  assert.deepEqual(failedWorkerState.goal, ['用户要求：修复支付并跑回归']);
  assert.deepEqual(failedWorkerState.evidence,
    ['失败：后台任务 backend：AssertionError: expected 200 got 500']);
  assert.deepEqual(collectTaskState({
    events: failedWorkerEvents, sessionId: 's', startTurnId: 'chat-a', currentTurnId: 'now',
    currentContent: '修复支付并跑回归',
  }), { goal: [], open: [], evidence: [] },
  '失败 Worker 的副作用未知，不能把普通完成后的同文重发当成安全重放');
});

test('任务状态补缺使用高精度续发与撤回规则', () => {
  const events = [
    { id: 'old', sessionId: 's', seq: 1, type: 'user_message', payload: { turnId: 'old', content: '完成旧任务' } },
    { id: 'fail', sessionId: 's', seq: 2, type: 'tool_result', payload: {
      turnId: 'old', toolName: 'run_shell', ok: false, summary: '旧失败', output: { exitCode: 1 },
    } },
    { id: 'done', sessionId: 's', seq: 3, type: 'turn_completed', payload: { turnId: 'old', finishReason: 'stop' } },
  ];
  const collect = currentContent => collectTaskState({
    events, sessionId: 's', startTurnId: 'old', currentTurnId: 'now', currentContent,
  });
  for (const content of [
    '把刚才失败的地方修一下',
    'Also add a regression test',
    '重新做一遍',
    '压缩后续发',
    '再次续发',
    '不要取消英文报告，继续写完',
    '不要停止，继续刚才的任务',
    '请勿取消英文报告，继续处理',
    '不要取消英文报告，补充中文日报的数据来源',
    '继续，但失败就停止，不要重试',
    '按刚才的方案继续',
    '修复刚才的报错',
    '根据刚才的报错修复',
    '重试刚才失败的测试',
    '继续处理',
    '继续处理刚才失败的阶段',
    '接着做',
    '继续改',
    '继续修复其他文件',
    '继续刚才的任务，但取消报告导出按钮的禁用状态，改为可用',
    "please don't cancel the English report; continue writing it",
    'do not start a new task; continue the current one',
    'do not start a new task\ncontinue the current one',
  ]) {
    assert.match(collect(content).goal[0] ?? '', /完成旧任务/u, `明确续做仍应恢复：${content}`);
  }
  for (const content of [
    '把原材料改为环保材质，写一份采购方案',
    '保留当前目录结构，写一份迁移报告',
    '新增一份接口文档',
    '写一份采购方案，以当前库存为准',
    '继续使用 Vue 开发一个全新的客户管理后台',
    '继续开发票系统',
    '继续处理报销单',
    '继续检查发票系统',
    '继续修复发票导出',
    '重新检查发票系统',
    '再次验证支付接口',
    '重新生成一份员工入职手册',
    'Create an invoice based on the existing customer record',
    'Add validation for the signup form',
    'Retry a completely unrelated deployment',
    '完成旧任务',
    '继续刚才的任务，但取消英文报告，改做中文日报',
    '把刚才任务改成中文日报',
    '将当前任务换成中文日报',
    '当前任务改成中文日报',
    '这个任务换成中文日报',
    '这项需求改为中文日报',
    '结束当前任务，重新做中文日报',
    '继续写另一篇完全不同的文章',
    '同时修复另一个项目的问题',
    '不要取消英文报告，改做中文日报',
    '我们不取消英文报告，改做中文日报',
    '取消报告导出按钮的禁用状态，改为可用',
    '停止英文报告构建并改为增量构建',
    '停止英文报告，然后继续中文日报',
    '撤销刚才的提交',
    '把文案里的“停止”改成“暂停”',
    '实现一个开始新任务的按钮',
    '请解释“取消英文报告，改做中文日报”这个方案',
    'continue the old task, but cancel the English report and write a Chinese daily report instead',
    'continue the old task\nbut cancel the English report and write a Chinese daily report instead',
    'stop the current task, but save a draft first',
    '不要继续',
    '不要再继续处理',
    '让页面支持继续',
    '先暂停通知，但让服务继续',
    '取消这个任务',
    '停止，不做了',
    '取消吧，别做了',
    '算了，不用继续了',
  ]) {
    assert.deepEqual(collect(content), { goal: [], open: [], evidence: [] },
      `新目标或明确撤回不得恢复旧任务：${content}`);
  }
});

test('任务状态补缺只按当前有效目标绑定同名续发，拒绝归属不明的业务对象', () => {
  const event = (seq, type, payload) => ({
    id: 'e-' + seq, sessionId: 's', seq, type,
    payload: { turnId: 'report', ...payload }, createdAt: '2026-12-30T00:00:00.000Z',
  });
  const reportEvents = [
    event(1, 'user_message', { content: '请写英文季度报告' }),
    event(2, 'tool_result', {
      toolName: 'run_shell', ok: false, summary: 'ReportError: 旧失败', output: { exitCode: 1 },
    }),
    event(3, 'turn_completed', { finishReason: 'stop' }),
  ];
  const collectReport = currentContent => collectTaskState({
    events: reportEvents, sessionId: 's', startTurnId: 'report', currentTurnId: 'now', currentContent,
  });
  for (const currentContent of [
    '继续英文季度报告，补充图表',
    '接着英文季度报告并补图表',
  ]) {
    const recovered = collectReport(currentContent);
    assert.match(recovered.goal[0] ?? '', /请写英文季度报告/u, `主题明确时应恢复：${currentContent}`);
    assert.deepEqual(recovered.evidence, ['失败：run_shell：退出码 1：ReportError: 旧失败']);
  }
  for (const currentContent of [
    '继续处理报销单',
    '继续检查发票系统',
    '继续修复发票导出',
    '重新检查发票系统',
    '再次验证支付接口',
    'continue writing a completely new article',
  ]) {
    assert.deepEqual(collectReport(currentContent), { goal: [], open: [], evidence: [] },
      `宾语与旧目标无明确关系时不得自动恢复：${currentContent}`);
  }

  const forbiddenDeleteEvents = [
    event(1, 'user_message', { content: '不要删除生产数据，只写迁移说明' }),
    event(2, 'tool_result', {
      toolName: 'run_shell', ok: false, summary: 'MigrationError: 迁移失败', output: { exitCode: 2 },
    }),
    event(3, 'turn_completed', { finishReason: 'stop' }),
  ];
  assert.deepEqual(collectTaskState({
    events: forbiddenDeleteEvents, sessionId: 's', startTurnId: 'report', currentTurnId: 'now',
    currentContent: '继续删除',
  }), { goal: [], open: [], evidence: [] },
  '否定语境里出现的动作不能证明这是要继续的旧目标');

  const correctedEvents = [
    event(1, 'user_message', { content: '请写英文季度报告' }),
    event(2, 'turn_instruction', { content: '改为写中文日报，保留数据来源' }),
    event(3, 'tool_result', {
      toolName: 'run_shell', ok: false, summary: 'ChineseReportError: 中文模板失败',
      output: { exitCode: 2 },
    }),
    event(4, 'turn_completed', { finishReason: 'aborted' }),
  ];
  for (const currentContent of ['继续中文日报', '继续整理中文日报，核对数据来源', '接着做', '继续改']) {
    const recovered = collectTaskState({
      events: correctedEvents, sessionId: 's', startTurnId: 'report', currentTurnId: 'now', currentContent,
    });
    assert.match(recovered.goal.join('\n'), /改为写中文日报，保留数据来源/u,
      `最新轮中纠正必须参与续发归属：${currentContent}`);
    assert.deepEqual(recovered.evidence,
      ['失败：run_shell：退出码 2：ChineseReportError: 中文模板失败']);
  }
  assert.deepEqual(collectTaskState({
    events: correctedEvents, sessionId: 's', startTurnId: 'report', currentTurnId: 'now',
    currentContent: '继续英文季度报告',
  }), { goal: [], open: [], evidence: [] },
  '已被最新轮中纠正覆盖的旧目标不得穿透当前有效要求');
});

test('任务状态补缺在中文标点与闭合定界符处结束脱敏值并保留约束后缀', () => {
  for (const [goal, expected] of [
    ['ERROR: token=abc-123，保留旧接口并跑回归', '用户要求：ERROR: [已隐藏]，保留旧接口并跑回归'],
    ['部署 release：token=abc-123；保留旧接口并跑回归', '用户要求：部署 release：[已隐藏]；保留旧接口并跑回归'],
    ['ERROR: token=abc-123）保留旧接口并跑回归', '用户要求：ERROR: [已隐藏]）保留旧接口并跑回归'],
    ['ERROR: token=abc-123】保留旧接口并跑回归', '用户要求：ERROR: [已隐藏]】保留旧接口并跑回归'],
  ]) {
    const events = [
      { id: 'secret-user', sessionId: 's', seq: 1, role: 'user', type: 'user_message',
        payload: { turnId: 'secret', content: goal }, createdAt: '2026-12-30T00:00:00.000Z' },
      { id: 'secret-done', sessionId: 's', seq: 2, role: 'system', type: 'turn_completed',
        payload: { turnId: 'secret', finishReason: 'stop' }, createdAt: '2026-12-30T00:00:01.000Z' },
    ];
    const input = {
      events, sessionId: 's', startTurnId: 'secret', currentTurnId: 'next', currentContent: '继续处理',
    };
    assert.deepEqual(collectTaskState(input).goal, [expected]);
    assert.equal(collectTaskState({ ...input, visible: ['ERROR: [已隐藏]'] }).goal.length, 1,
      '只有脱敏占位符或截断前缀不能证明完整约束已经送达');
    assert.doesNotMatch(JSON.stringify(collectTaskState(input)), /abc-123/u);
  }
});

test('任务状态补缺保留完整多行目标，并在多目标预算不足时逐项标记缺失', () => {
  const event = (seq, type, payload) => ({
    id: 'e-' + seq, sessionId: 's', seq, type,
    payload: { turnId: 't1', ...payload }, createdAt: '2026-12-30T00:00:00.000Z',
  });
  const multiline = '请按以下格式生成配置：\n```yaml\nserver:\n  port: 8080\n```';
  const multilineInput = {
    events: [
      event(1, 'user_message', { content: multiline }),
      event(2, 'turn_completed', { finishReason: 'stop' }),
    ],
    sessionId: 's', startTurnId: 't1', currentTurnId: 't2', currentContent: '继续处理',
  };
  assert.equal(collectTaskState(multilineInput).goal[0], '用户要求：' + multiline);
  assert.match(buildTaskStateBlocks(multilineInput)[0].content, /server:\n  port: 8080/u,
    '完整恢复必须保留换行与缩进，不能压平成一行');

  const longGoal = '必须保留数据库审计。' + '约束'.repeat(100);
  const constrained = {
    events: [
      event(1, 'user_message', { content: longGoal }),
      event(2, 'turn_instruction', { content: '保留公开接口' }),
      event(3, 'turn_completed', { finishReason: 'stop' }),
    ],
    sessionId: 's', startTurnId: 't1', currentTurnId: 't2', currentContent: '继续处理',
  };
  const compact = buildTaskStateBlocks({ ...constrained, maxBytes: 220 })[0]?.content ?? '';
  assert.match(compact, /保留公开接口/u, '短纠正装得下时应完整保留');
  assert.match(compact, /用户要求未完整恢复.*#1|#1.*用户要求未完整恢复/u,
    '短纠正不得挤掉较长主目标，装不下时必须留下带序号的缺失标记');
  assert.ok(Buffer.byteLength(compact, 'utf8') <= 220);

  const many = {
    events: [
      event(1, 'user_message', { content: '主目标：修复支付' }),
      event(2, 'turn_instruction', { content: '补充一：保留缓存' }),
      event(3, 'turn_instruction', { content: '补充二：补回归测试' }),
      event(4, 'turn_instruction', { content: '补充三：更新文档' }),
      event(5, 'turn_completed', { finishReason: 'stop' }),
    ],
    sessionId: 's', startTurnId: 't1', currentTurnId: 't2', currentContent: '继续处理',
  };
  const withoutVisible = buildTaskStateBlocks(many)[0].content;
  assert.match(withoutVisible, /主目标：修复支付.*补充二：补回归测试.*补充三：更新文档/su,
    '数量上限内必须同时保留段首主目标和最新纠正');
  assert.match(withoutVisible, /另有 1 条用户要求未完整恢复（消息 #2/u,
    '超过数量上限的要求也必须明确记录缺失序号');

  const withLatestVisible = buildTaskStateBlocks({
    ...many, visible: ['补充三：更新文档'],
  })[0].content;
  assert.match(withLatestVisible, /主目标：修复支付/u,
    '先排除完整可见项再选条目，近期已送达的纠正不得挤掉不可见主目标');
});

test('会话事件投影保留快照与检查点所属轮次供任务边界过滤', t => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-history-scope-'));
  const store = new Store(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const session = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'claude-code' });
  store.append(session.id, 'tool', 'snapshot_created', {
    sessionId: session.id, turnId: 'task-a', snapshot: { id: 'snap-a', filePath: 'a.ts' },
  });
  store.append(session.id, 'tool', 'checkpoint_created', {
    sessionId: session.id, turnId: 'task-b', checkpoint: { id: 'check-b', files: [] },
  });
  store.append(session.id, 'user', 'user_message', {
    sessionId: session.id, turnId: 'task-c', content: '核对任务 A',
    replyTo: { messageId: 'source-message', role: 'user', excerpt: '原消息', createdAt: '2026-12-30T00:00:00.000Z' },
  });
  const projected = store.conversationEvents(session.id);
  assert.deepEqual(projected.map(event => [
    event.type, event.payload.turnId,
    event.payload.snapshot?.id ?? event.payload.checkpoint?.id,
    event.payload.replyToMessageId,
  ]), [
    ['snapshot_created', 'task-a', 'snap-a', undefined],
    ['checkpoint_created', 'task-b', 'check-b', undefined],
    ['user_message', 'task-c', undefined, 'source-message'],
  ], '任务状态恢复需要保留轮次、快照标识与引用目标，不能只按事件位置猜测');
});

test('P0-2：真实 SessionRouter 续发（含 delta_handoff）、取消恢复、原生压缩、Skill 变化与脱敏诊断全流程', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-ctx-router-'));
  const initDb = new Store(home);
  initDb.saveHarnessConfig('claude-code', { executablePath: process.execPath });
  initDb.close();

  const seen = [];
  let triggerAbortBeforeDeliver = false;
  let triggerAbortAfterDeliver = false;
  let triggerNativeCompact = false;

  const adapter = makeFakeClaudeAdapter(async (request, callbacks) => {
    const idx = seen.length;
    seen.push({
      externalSessionId: request.externalSessionId,
      systemAppend: request.systemAppend ?? '',
      hostSkillGuidance: request.hostSkillGuidance ?? '',
      handoffPrefix: request.handoffPrefix ?? '',
      prompt: request.input.content,
    });
    if (triggerAbortBeforeDeliver) {
      triggerAbortBeforeDeliver = false;
      await new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('未按预期中止')), 5000);
        request.signal.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(request.signal.reason ?? new Error('aborted'));
        }, { once: true });
      });
      return;
    }
    callbacks.delivered?.();
    callbacks.bind(request.externalSessionId || 'native-claude-sess-001');
    if (triggerNativeCompact) {
      triggerNativeCompact = false;
      callbacks.nativeCompacted?.({ trigger: 'auto', preTokens: 168000 });
    }
    if (triggerAbortAfterDeliver) {
      triggerAbortAfterDeliver = false;
      await new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('未按预期中止')), 5000);
        request.signal.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(request.signal.reason ?? new Error('aborted'));
        }, { once: true });
      });
      return;
    }
    callbacks.emit('text_delta', { delta: `turn-${idx + 1}-ok` });
  });

  const runtime = await startRuntime({ home, host: createKeychain(), externalHarnesses: [adapter] });
  t.after(async () => {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });

  const api = async (path, method = 'GET', body) => {
    const res = await fetch(`${runtime.config.baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${runtime.config.token}`, 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return res.json();
  };

  const session = (await api('/sessions', 'POST', {
    workspaceId: PERSONAL_WORKSPACE_ID,
    harnessId: 'claude-code',
  })).data;
  const base = `/sessions/${session.id}`;

  const waitTurn = () => waitUntil(async () => {
    const events = (await api(`${base}/events`)).data;
    const last = events.filter(e => e.type === 'turn_completed' || e.type === 'turn_error').at(-1);
    return last && events.filter(e => e.type === 'turn_started').length === events.filter(e => e.type === 'turn_completed' || e.type === 'turn_error').length;
  });

  // 1. 首次对话：完整投递宿主指令
  await api(`${base}/messages`, 'POST', { content: '帮我修复 TypeScript 类型报错', harnessId: 'claude-code', modelId: 'claude-sonnet-4-5' });
  await waitTurn();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].externalSessionId, undefined);
  assert.ok(seen[0].systemAppend.length > 0, '首轮应注入宿主指引');
  assert.equal(seen[0].hostSkillGuidance, '', 'hostSkillGuidance 应纳入统一去重块而非绕过拼接');

  // 2. 连续续发：同原生会话，重复宿主前缀为 0
  await api(`${base}/messages`, 'POST', { content: '继续检查第二个文件', harnessId: 'claude-code', modelId: 'claude-sonnet-4-5' });
  await waitTurn();
  assert.equal(seen.length, 2);
  assert.equal(seen[1].externalSessionId, 'native-claude-sess-001');
  assert.equal(seen[1].systemAppend, '', '未变化续发时 systemAppend 必须为空（0 重复注入）');
  assert.equal(seen[1].hostSkillGuidance, '', '续发不得绕过去重注入 hostSkillGuidance');

  // 3. 已送达后取消 -> 下轮触发 delta_handoff，但仍复用同一原生会话 ID，不得重投宿主前缀
  triggerAbortAfterDeliver = true;
  await api(`${base}/messages`, 'POST', { content: '执行一次将被取消的任务', harnessId: 'claude-code', modelId: 'claude-sonnet-4-5' });
  await waitUntil(() => seen.length === 3);
  await new Promise(r => setTimeout(r, 80));
  await api(`${base}/abort`, 'POST', {});
  await waitTurn();
  assert.equal(seen[2].systemAppend, '');

  await api(`${base}/messages`, 'POST', { content: '取消后继续', harnessId: 'claude-code', modelId: 'claude-sonnet-4-5' });
  await waitTurn();
  assert.equal(seen.length, 4);
  assert.equal(seen[3].externalSessionId, 'native-claude-sess-001', '取消后续发必须复用同一原生会话');
  assert.match(seen[3].handoffPrefix, /上轮已中止/u);
  assert.equal(seen[3].systemAppend, '', '修复根因1：delta_handoff 复用同一原生会话时不得重复投递未变化的宿主前缀');

  // 4. 触发原生上下文压缩 -> 下轮仍复用原会话，仅按需恢复必要块，不触发 full_handoff
  triggerNativeCompact = true;
  await api(`${base}/messages`, 'POST', { content: '继续处理并触发原生压缩', harnessId: 'claude-code', modelId: 'claude-sonnet-4-5' });
  await waitTurn();
  assert.equal(seen.length, 5);

  await api(`${base}/messages`, 'POST', { content: '压缩后续发', harnessId: 'claude-code', modelId: 'claude-sonnet-4-5' });
  await waitTurn();
  assert.equal(seen.length, 6);
  assert.equal(seen[5].externalSessionId, 'native-claude-sess-001', '原生压缩后应继续复用原原生会话');
  assert.equal(seen[5].handoffPrefix, '', '原生压缩后不应无条件重发全量历史交接');
  assert.ok(seen[5].systemAppend.length > 0, '原生压缩后应按需恢复必要约束块');

  // 5. 检查脱敏运行时诊断报告
  const diagRes = await fetch(`${runtime.config.baseUrl}/app/diagnostics/runtime`, {
    headers: { Authorization: `Bearer ${runtime.config.token}` },
  });
  const report = (await diagRes.json()).data;
  const sessionTurns = report.turns.filter(item => item.sessionId === session.id);
  assert.equal(sessionTurns.length, 6);
  assert.equal(sessionTurns[0].contextDelivery.nativeSessionReuse, 'created');
  assert.equal(sessionTurns[1].contextDelivery.nativeSessionReuse, 'resumed');
  assert.equal(sessionTurns[1].contextDelivery.duplicateSkippedRatio, 1);
  assert.equal(sessionTurns[3].contextDelivery.nativeSessionReuse, 'delta_resumed');
  assert.equal(sessionTurns[3].contextDelivery.duplicateSkippedRatio, 1);
  assert.equal(sessionTurns[5].contextDelivery.reinjectReason, 'native_compacted');
  assert.equal(sessionTurns[5].contextDelivery.nativeCompactionCount, 1);
  assert.equal(typeof sessionTurns[5].contextDelivery.creaoneModelRequests, 'number');
  const diagJson = JSON.stringify(sessionTurns);
  assert.equal(diagJson.includes('帮我修复 TypeScript'), false, '诊断报告不得包含用户正文');
});

test('P0-2b：任务状态补缺开启后只在原生压缩后的交接末尾追加一次，不进系统块，正常续发不补', { timeout: 30_000 }, async t => {
  const preparation = [];
  const measure = data => preparation.push(data);
  handoffMeasurements.subscribe(measure);
  t.after(() => handoffMeasurements.unsubscribe(measure));
  const home = mkdtempSync(join(tmpdir(), 'creaone-ctx-taskstate-'));
  const initDb = new Store(home);
  initDb.saveHarnessConfig('claude-code', { executablePath: process.execPath });
  initDb.patchAgentConfig({ taskStateRecoveryEnabled: true });
  initDb.close();

  const seen = [];
  let triggerNativeCompact = false;
  let forceFallback = false;
  let failModernOutcome = false;
  const adapter = makeFakeClaudeAdapter(async (request, callbacks) => {
    if (forceFallback) {
      assert.ok(request.resumeFallbackPrefix);
      callbacks.resumeFallback();
      seen.push({ handoffPrefix: request.resumeFallbackPrefix, systemAppend: request.systemAppend });
      callbacks.bind('new-fallback-thread');
      callbacks.delivered();
      callbacks.emit('text_delta', { delta: 'fallback-ok' });
      forceFallback = false;
      return;
    }
    seen.push({ systemAppend: request.systemAppend ?? '', handoffPrefix: request.handoffPrefix ?? '', prompt: request.input.content });
    callbacks.delivered?.();
    callbacks.bind(request.externalSessionId || 'native-claude-sess-001');
    if (triggerNativeCompact) {
      triggerNativeCompact = false;
      callbacks.nativeCompacted?.({ trigger: 'auto', preTokens: 168000 });
    }
    if (failModernOutcome) {
      failModernOutcome = false;
      callbacks.emit('tool_call', {
        callId: 'modern-failure', toolName: 'run_shell', args: {}, riskLevel: 'L1',
      });
      callbacks.emit('tool_result', {
        callId: 'modern-failure', toolName: 'run_shell', ok: false, summary: '现代恢复失败',
        output: { exitCode: 7, aggregatedOutput: 'ModernGateError: 连接中断前的失败证据' }, durationMs: 5,
      });
      callbacks.reportOutcome?.({ confirmedStarted: true, stderrSummary: 'ECONNRESET' });
      throw new Error('ECONNRESET');
    }
    callbacks.emit('text_delta', { delta: `turn-${seen.length}-ok` });
  });
  adapter.resumeFallbackHandoff = true;
  const runtime = await startRuntime({ home, host: createKeychain(), externalHarnesses: [adapter] });
  t.after(async () => {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });
  const api = async (path, method = 'GET', body) => (await fetch(`${runtime.config.baseUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${runtime.config.token}`, 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })).json();
  const session = (await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'claude-code' })).data;
  const base = `/sessions/${session.id}`;
  const waitTurn = () => waitUntil(async () => {
    const events = (await api(`${base}/events`)).data;
    return events.filter(e => e.type === 'turn_started').length === events.filter(e => e.type === 'turn_completed' || e.type === 'turn_error').length;
  });
  const send = async content => {
    await api(`${base}/messages`, 'POST', { content, harnessId: 'claude-code', modelId: 'claude-sonnet-4-5' });
    await waitTurn();
  };
  const marker = /当前任务目标与最新纠正/u;

  await send('修复订单重复扣款，不改公开接口');
  await send('再补一条并发回归测试');
  // 没有恢复信号：首次建连与正常续发都不补任务块。
  assert.doesNotMatch(seen[0].handoffPrefix + seen[1].handoffPrefix, marker);

  triggerNativeCompact = true;
  await send('继续处理并触发原生压缩');
  assert.doesNotMatch(seen[2].handoffPrefix, marker, '压缩通知之前的计划不补投');
  await send('压缩后续发');
  const recovered = seen[3];
  assert.match(recovered.handoffPrefix, marker, '原生压缩后应在交接末尾补入任务缺项');
  assert.equal(recovered.handoffPrefix.split('当前任务目标与最新纠正').length - 1, 1, '缺项只出现一次');
  assert.match(recovered.handoffPrefix, /修复订单重复扣款/u);
  assert.match(recovered.handoffPrefix, /再补一条并发回归测试/u);
  assert.doesNotMatch(recovered.handoffPrefix, /压缩后续发/u, '当前正文总会送达，不作为缺项重复');
  assert.doesNotMatch(recovered.systemAppend, marker, '任务缺项不得进入系统块');

  // 缺项哈希已随本次计划确认：之后的正常续发不再补投。
  await send('再次续发');
  assert.doesNotMatch(seen[4].handoffPrefix, marker);
  assert.ok(preparation.some(item => item.mode === 'resume' && item.fallbackBytes > 0 && item.preparationMs >= 0));
  assert.equal(preparation.at(-1).deliveredBytes, 0, '预备回退字节不计入正常续发');
  triggerNativeCompact = true;
  await send('以最新约束为准，保留原始报错');
  await send('以最新约束为准，保留原始报错');
  assert.doesNotMatch(seen[6].handoffPrefix, /保留原始报错/u, '正文已有的要求不补发');
  triggerNativeCompact = true;
  await send('重新验证并保留首个错误');
  forceFallback = true;
  await send('继续处理');
  assert.equal(seen[8].handoffPrefix.split('重新验证并保留首个错误').length - 1, 1, '实际回退按完整交接重新核对');
  assert.doesNotMatch(seen[8].systemAppend, marker);
  await send('回退后正常续发');
  assert.doesNotMatch(seen[9].handoffPrefix, marker);
  assert.ok(preparation.some(item => item.fallback && item.deliveredBytes > 0));
  assert.doesNotMatch(JSON.stringify(preparation), /修复订单/u);

  // 新版错误事件只有 outcomeStatus/recoveryMode，不再写旧 interrupted/recoverable 字段。
  failModernOutcome = true;
  await send('继续完善订单修复，准备核对失败结果');
  const failedEvents = (await api(`${base}/events`)).data.filter(event => event.type === 'turn_error');
  const modernFailure = failedEvents.at(-1);
  assert.ok(modernFailure, '应记录真实失败轮次');
  assert.equal(modernFailure.payload.interrupted, undefined);
  assert.equal(modernFailure.payload.recoverable, undefined);
  assert.ok(modernFailure.payload.outcomeStatus);
  assert.ok(modernFailure.payload.recoveryMode);

  await send('继续核对刚才的失败');
  assert.equal(seen.length, 12);
  assert.match(seen[11].handoffPrefix, /ModernGateError: 连接中断前的失败证据/u,
    '现代 outcomeStatus/recoveryMode 错误也必须在 delta_handoff 中打开任务状态恢复');
  assert.doesNotMatch(seen[11].systemAppend, marker);
});

test('P0-2b：取消英文报告并改做中文日报后，恢复块只包含当前业务目标', { timeout: 30_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-ctx-taskboundary-'));
  const initDb = new Store(home);
  initDb.saveHarnessConfig('claude-code', { executablePath: process.execPath });
  initDb.patchAgentConfig({ taskStateRecoveryEnabled: true });
  initDb.close();

  const seen = [];
  const adapter = makeFakeClaudeAdapter(async (request, callbacks) => {
    const prompt = request.input.content ?? '';
    seen.push({ prompt, handoffPrefix: request.handoffPrefix ?? '', systemAppend: request.systemAppend ?? '' });
    callbacks.delivered?.();
    callbacks.bind(request.externalSessionId || 'native-boundary-thread');
    if (prompt.includes('请写英文季度报告')) {
      callbacks.emit('tool_call', {
        callId: 'english-report-check', toolName: 'run_shell', args: {}, riskLevel: 'L1',
      });
      callbacks.emit('tool_result', {
        callId: 'english-report-check', toolName: 'run_shell', ok: false, summary: '英文报告检查失败',
        output: {
          exitCode: 1,
          aggregatedOutput: 'ReportTemplateError: ENGLISH_REPORT_OLD_FAILURE',
        }, durationMs: 5,
      });
      callbacks.nativeCompacted?.({ trigger: 'auto', preTokens: 168000 });
      callbacks.emit('text_delta', { delta: '英文模板检查失败，等待纠正。' });
      return;
    }
    if (prompt.includes('取消英文报告')) callbacks.nativeCompacted?.({ trigger: 'auto', preTokens: 169000 });
    callbacks.emit('text_delta', { delta: '已按当前目标处理。' });
  });
  const runtime = await startRuntime({ home, host: createKeychain(), externalHarnesses: [adapter] });
  t.after(async () => {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });
  const api = async (path, method = 'GET', body) => (await fetch(`${runtime.config.baseUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${runtime.config.token}`, 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })).json();
  const session = (await api('/sessions', 'POST', {
    workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'claude-code',
  })).data;
  const base = `/sessions/${session.id}`;
  const waitTurn = () => waitUntil(async () => {
    const events = (await api(`${base}/events`)).data;
    return events.filter(event => event.type === 'turn_started').length ===
      events.filter(event => event.type === 'turn_completed' || event.type === 'turn_error').length;
  });
  const send = async content => {
    const accepted = await api(`${base}/messages`, 'POST', {
      content, harnessId: 'claude-code', modelId: 'claude-sonnet-4-5',
    });
    assert.equal(accepted.code, 0, accepted.message);
    await waitTurn();
  };

  await send('请写英文季度报告');
  await send('取消英文报告，改做中文日报');
  assert.doesNotMatch(seen[1].handoffPrefix, /英文季度报告|ENGLISH_REPORT_OLD_FAILURE|英文报告检查失败/u,
    '当前消息明确撤回并替换目标时，恢复块不得先注入旧目标或旧失败');

  await send('继续整理中文日报，核对数据来源');
  assert.match(seen[2].handoffPrefix, /当前任务目标与最新纠正[\s\S]*取消英文报告，改做中文日报/u);
  assert.doesNotMatch(seen[2].handoffPrefix,
    /请写英文季度报告|ENGLISH_REPORT_OLD_FAILURE|英文报告检查失败|退出码 1/u,
    '压缩后的恢复块只能使用替换目标之后的事件');
  assert.doesNotMatch(seen[2].systemAppend, /当前任务目标与最新纠正/u,
    '业务任务状态仍只能追加到交接末尾，不能污染稳定系统块');
});

test('只读 Claude Code 独立挂载历史回查，不宣告编排或宿主工具', { timeout: 30_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-ctx-readonly-taskstate-'));
  const initDb = new Store(home);
  initDb.saveHarnessConfig('claude-code', { executablePath: process.execPath });
  initDb.patchAgentConfig({ taskStateRecoveryEnabled: true });
  initDb.close();

  const seen = [];
  const adapter = makeFakeClaudeAdapter(async (request, callbacks) => {
    seen.push({
      permissionCap: request.permissionCap,
      handoffPrefix: request.handoffPrefix ?? '',
      systemAppend: request.systemAppend ?? '',
      mcpServers: Object.keys(request.mcpServers ?? {}),
    });
    callbacks.delivered?.();
    callbacks.bind(request.externalSessionId || 'readonly-native-thread');
    if (seen.length === 1) callbacks.nativeCompacted?.({ trigger: 'auto', preTokens: 168000 });
    callbacks.emit('text_delta', { delta: '只读轮已完成。' });
  });
  const runtime = await startRuntime({ home, host: createKeychain(), externalHarnesses: [adapter] });
  t.after(async () => {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });
  const api = async (path, method = 'GET', body) => (await fetch(`${runtime.config.baseUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${runtime.config.token}`, 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })).json();
  const profile = (await api('/assistant/profile')).data;
  const patched = await api('/assistant/profile', 'PATCH', {
    expectedRevision: profile.revision,
    permissionCap: 'read_only',
    defaultHarnessId: 'claude-code',
    defaultModelId: 'claude-sonnet-4-5',
  });
  assert.equal(patched.code, 0, patched.message);
  const topic = (await api('/assistant/topics', 'POST', { title: '只读恢复检查' })).data;
  const base = `/sessions/${topic.sessionId}`;
  const waitTurn = () => waitUntil(async () => {
    const events = (await api(`${base}/events`)).data;
    return events.filter(event => event.type === 'turn_started').length ===
      events.filter(event => event.type === 'turn_completed' || event.type === 'turn_error').length;
  });
  const send = async (content, collaborationMode) => {
    const accepted = await api(`${base}/messages`, 'POST', {
      content, ...(collaborationMode ? { collaborationMode } : {}),
    });
    assert.equal(accepted.code, 0, accepted.message);
    await waitTurn();
  };

  await send('必须保留完整业务约束：' + '约束'.repeat(350));
  await send('继续处理', 'single');
  assert.equal(seen[0].permissionCap, 'read_only');
  assert.equal(seen[1].permissionCap, 'read_only');
  assert.deepEqual(seen[0].mcpServers, ['creaone-orchestrator'],
    '只读 Claude Code 可挂载仅暴露 read_session_history 的受限 MCP');
  assert.deepEqual(seen[1].mcpServers, ['creaone-orchestrator']);
  assert.match(seen[0].systemAppend, /read_session_history/u);
  assert.doesNotMatch(seen[0].systemAppend,
    /dispatch_task|list_agents|creaone-orchestrator|用户设置的多 Agent 编排规则|单 Agent 模式|CreaOne 宿主工具遵守|编码写入任务默认在独立 Git 工作树完成/u,
    '只读 Claude Code 默认协同系统提示只能宣告只读历史回查，不得宣告编排或宿主能力');
  assert.match(seen[1].systemAppend, /单 Agent 模式：用户已选择单 Agent/u);
  assert.match(seen[1].systemAppend, /read_session_history/u);
  assert.doesNotMatch(seen[1].systemAppend,
    /creaone-orchestrator|dispatch_task|用户设置的多 Agent 编排规则|CreaOne 宿主工具遵守|编码写入任务默认在独立 Git 工作树完成/u,
    '只读 Claude Code 单 Agent 系统提示不得宣告未挂载的 MCP 能力');
  assert.match(seen[1].handoffPrefix, /当前任务目标与最新纠正/u);
  assert.match(seen[1].handoffPrefix, /按序号回查/u,
    '受限历史 MCP 实际可用时应保留可定位的回查方式');
  assert.doesNotMatch(seen[1].handoffPrefix, /未包含在本次交接中/u);
  assert.doesNotMatch(seen[1].systemAppend, /当前任务目标与最新纠正/u);

  const readOnlyProfile = (await api('/assistant/profile')).data;
  const standard = await api('/assistant/profile', 'PATCH', {
    expectedRevision: readOnlyProfile.revision,
    permissionCap: 'standard',
  });
  assert.equal(standard.code, 0, standard.message);
  await send('标准权限下保留历史回查提示', 'single');
  assert.equal(seen[2].permissionCap, undefined);
  assert.deepEqual(seen[2].mcpServers, ['creaone-orchestrator']);
  assert.match(seen[2].systemAppend, /单 Agent 模式：用户已选择单 Agent/u);
  assert.match(seen[2].systemAppend, /read_session_history/u,
    'historyLookup 实际可用时仍应保留历史回查提示');
  assert.doesNotMatch(seen[2].systemAppend,
    /creaone-orchestrator|dispatch_task|用户设置的多 Agent 编排规则/u,
    '单 Agent 模式即使 MCP 可用也不得恢复派单指引或编排配置');
  await send('标准权限默认协同恢复正常');
  assert.deepEqual(seen[3].mcpServers, ['creaone-orchestrator']);
  assert.match(seen[3].systemAppend, /creaone-orchestrator/u);
  assert.match(seen[3].systemAppend, /dispatch_task/u);
  assert.match(seen[3].systemAppend, /编码写入任务默认在独立 Git 工作树完成/u);
  assert.match(seen[3].systemAppend, /用户设置的多 Agent 编排规则/u,
    'MCP 实际可用时仍应恢复默认协同规则与编排配置');
  assert.doesNotMatch(seen[3].systemAppend, /单 Agent 模式/u);
});

test('只读 Codex 与 Pi 保留实际可用的编排 MCP 和对应提示', { timeout: 30_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-ctx-readonly-mcp-'));
  const initDb = new Store(home);
  for (const id of ['codex', 'pi']) initDb.saveHarnessConfig(id, { executablePath: process.execPath });
  initDb.close();

  const seen = new Map([['codex', []], ['pi', []]]);
  const makeAdapter = id => makeFakeExternalAdapter(async (request, callbacks) => {
    seen.get(id).push({
      permissionCap: request.permissionCap,
      systemAppend: request.systemAppend ?? '',
      mcpServers: Object.keys(request.mcpServers ?? {}),
    });
    callbacks.delivered?.();
    callbacks.bind(request.externalSessionId || `${id}-readonly-thread`);
    callbacks.emit('text_delta', { delta: `${id}-ok` });
  }, {
    id,
    name: id === 'codex' ? 'Mock Codex' : 'Mock Pi',
    canInjectMcp: id === 'codex',
    probeCapabilities: id === 'pi' ? { canInjectMcp: true } : undefined,
    defaultModel: 'mock-model',
    models: [{ id: 'mock-model', name: 'Mock Model', isDefault: true }],
  });
  const runtime = await startRuntime({
    home, host: createKeychain(), externalHarnesses: [makeAdapter('codex'), makeAdapter('pi')],
  });
  t.after(async () => {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });
  const api = async (path, method = 'GET', body) => (await fetch(`${runtime.config.baseUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${runtime.config.token}`, 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })).json();
  const patchProfile = async (patch, message) => {
    const profile = (await api('/assistant/profile')).data;
    const updated = await api('/assistant/profile', 'PATCH', { expectedRevision: profile.revision, ...patch });
    assert.equal(updated.code, 0, message ?? updated.message);
  };
  const sendNewTopic = async (title, content, collaborationMode) => {
    const topic = (await api('/assistant/topics', 'POST', { title })).data;
    const base = `/sessions/${topic.sessionId}`;
    const accepted = await api(`${base}/messages`, 'POST', {
      content, ...(collaborationMode ? { collaborationMode } : {}),
    });
    assert.equal(accepted.code, 0, accepted.message);
    await waitUntil(async () => {
      const events = (await api(`${base}/events`)).data;
      return events.filter(event => event.type === 'turn_started').length ===
        events.filter(event => event.type === 'turn_completed' || event.type === 'turn_error').length;
    });
  };

  await patchProfile({ permissionCap: 'read_only', defaultHarnessId: 'codex', defaultModelId: 'mock-model' });
  await sendNewTopic('Codex 只读默认协同', '核对代码，不修改文件');
  assert.equal(seen.get('codex')[0].permissionCap, 'read_only');
  assert.deepEqual(seen.get('codex')[0].mcpServers, ['creaone-orchestrator']);
  assert.match(seen.get('codex')[0].systemAppend, /creaone-orchestrator/u);
  assert.match(seen.get('codex')[0].systemAppend, /dispatch_task/u);
  assert.match(seen.get('codex')[0].systemAppend, /编码写入任务默认在独立 Git 工作树完成/u);
  assert.match(seen.get('codex')[0].systemAppend, /用户设置的多 Agent 编排规则/u);
  assert.doesNotMatch(seen.get('codex')[0].systemAppend, /单 Agent 模式/u);
  await sendNewTopic('Codex 只读单 Agent', '继续只读核对', 'single');
  assert.deepEqual(seen.get('codex')[1].mcpServers, ['creaone-orchestrator']);
  assert.match(seen.get('codex')[1].systemAppend, /单 Agent 模式：用户已选择单 Agent/u);
  assert.match(seen.get('codex')[1].systemAppend, /read_session_history/u);
  assert.doesNotMatch(seen.get('codex')[1].systemAppend,
    /creaone-orchestrator|dispatch_task|用户设置的多 Agent 编排规则|编码写入任务默认在独立 Git 工作树完成/u);

  await patchProfile({ defaultHarnessId: 'pi', defaultModelId: 'mock-model' });
  await sendNewTopic('Pi 只读默认协同', '核对代码，不修改文件');
  assert.equal(seen.get('pi')[0].permissionCap, 'read_only');
  assert.deepEqual(seen.get('pi')[0].mcpServers, ['creaone-orchestrator']);
  assert.match(seen.get('pi')[0].systemAppend, /creaone-orchestrator/u);
  assert.match(seen.get('pi')[0].systemAppend, /dispatch_task/u);
  assert.match(seen.get('pi')[0].systemAppend, /CreaOne 宿主工具遵守当前会话审批权限/u);
  assert.match(seen.get('pi')[0].systemAppend, /用户设置的多 Agent 编排规则/u);
  assert.doesNotMatch(seen.get('pi')[0].systemAppend, /单 Agent 模式/u);
  await sendNewTopic('Pi 只读单 Agent', '继续只读核对', 'single');
  assert.deepEqual(seen.get('pi')[1].mcpServers, ['creaone-orchestrator']);
  assert.match(seen.get('pi')[1].systemAppend, /单 Agent 模式：用户已选择单 Agent/u);
  assert.match(seen.get('pi')[1].systemAppend, /read_session_history/u);
  assert.doesNotMatch(seen.get('pi')[1].systemAppend,
    /creaone-orchestrator|dispatch_task|用户设置的多 Agent 编排规则|编码写入任务默认在独立 Git 工作树完成/u);
});

test('P0-3：Claude Code 与 Codex 适配器被动感知原生压缩事件', async () => {
  const compactedClaude = [];
  const claude = new ClaudeCodeAdapter(async function* () {
    const boundary = { type: 'system', uuid: 'cc-op-1', subtype: 'compact_boundary', session_id: 'cc-1',
      compact_metadata: { trigger: 'auto', pre_tokens: 185000 } };
    yield boundary;
    yield boundary;
    yield { ...boundary, uuid: 'child-op', parent_tool_use_id: 'child' };
    yield { type: 'assistant', session_id: 'cc-1', message: { id: 'm1', content: [{ type: 'text', text: 'ok' }] } };
    yield { type: 'result', subtype: 'success', session_id: 'cc-1', num_turns: 1, is_error: false, result: 'ok' };
  });
  await claude.run({
    sessionId: 's1', turnId: 't1', cwd: process.cwd(), executablePath: process.execPath,
    input: { content: 'hi' }, signal: new AbortController().signal,
  }, {
    bind() {},
    emit() {},
    approve: () => true,
    nativeCompacted: info => compactedClaude.push(info),
  });
  assert.deepEqual(compactedClaude, [{ trigger: 'auto', preTokens: 185000 }]);

  const compactedCodex = [];
  const codex = new CodexAdapter(() => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    child.stdin.on('data', chunk => {
      for (const line of String(chunk).split('\n').filter(Boolean)) {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          child.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\n');
        } else if (msg.method === 'thread/start') {
          child.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: 'cx-1' } } }) + '\n');
        } else if (msg.method === 'turn/start') {
          child.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: 'tr-1' } } }) + '\n');
          child.stdout.write(JSON.stringify({ method: 'thread/compacted', params: { threadId: 'cx-1', turnId: 'tr-1', itemId: 'cmp-1' } }) + '\n');
          for (const id of ['cmp-2', 'cmp-2']) {
            child.stdout.write(JSON.stringify({ method: 'item/completed', params: { threadId: 'cx-1', turnId: 'tr-1',
              item: { id, type: 'contextCompaction' } } }) + '\n');
          }
          child.stdout.write(JSON.stringify({ method: 'thread/compacted', params: { threadId: 'cx-1', turnId: 'tr-1' } }) + '\n');
          child.stdout.write(JSON.stringify({ method: 'item/completed', params: { threadId: 'cx-1', turnId: 'tr-1', item: { id: 'cmp-1', type: 'contextCompaction' } } }) + '\n');
          child.stdout.write(JSON.stringify({ method: 'turn/completed', params: { threadId: 'cx-1', turnId: 'tr-1', turn: { id: 'tr-1', status: 'completed' } } }) + '\n');
        }
      }
    });
    return child;
  });
  try {
    await codex.run({
      sessionId: 's2', turnId: 't2', cwd: process.cwd(), executablePath: process.execPath,
      input: { content: 'hi' }, signal: new AbortController().signal,
    }, {
      bind() {},
      emit() {},
      approve: () => true,
      nativeCompacted: info => compactedCodex.push(info),
    });
  } finally {
    await codex.close();
  }
  assert.deepEqual(compactedCodex, [{ trigger: 'thread/compacted' }, { trigger: 'contextCompaction' },
    { trigger: 'thread/compacted' }], '仅同一操作 ID 去重，独立操作与无 ID 通知均保留');
});

test('P0-4：普通开发任务电脑操作指引精简对照与安全约束保留', () => {
  assert.equal(hasDesktopTaskIntent('修复 src/runtime/context-delivery.ts 的类型报错'), false);
  assert.equal(hasDesktopTaskIntent('帮我读取已打开的 Microsoft Edge 窗口里的标题'), true);

  const compact = buildComputerUseGuidance({
    supported: true,
    enabled: true,
    quarantined: false,
    adaptive: true,
    visionAvailable: true,
    userText: '修复 src/runtime/context-delivery.ts 的类型报错',
    tools: ['desktop_list_targets', 'desktop_observe', 'desktop_read', 'desktop_act'],
    binding: null,
  });
  const full = buildComputerUseGuidance({
    supported: true,
    enabled: true,
    quarantined: false,
    adaptive: true,
    visionAvailable: true,
    userText: '读取已打开的 Microsoft Edge 窗口',
    tools: ['desktop_list_targets', 'desktop_observe', 'desktop_read', 'desktop_act'],
    binding: null,
  });
  assert.equal(compact, COMPUTER_USE_COMPACT_GUIDANCE);
  assert.equal(full, COMPUTER_USE_GUIDANCE);
  assert.ok(compact.length < full.length * 0.35, `精简版长度应显著低于完整版（${compact.length} vs ${full.length}）`);
  assert.match(compact, /禁止用终端脚本绕过桌面授权/u);
  assert.match(compact, /拒绝授权或停止后严禁换工具绕过/u);
  console.log(`BENCH_DESKTOP_GUIDANCE: fullChars=${full.length} compactChars=${compact.length} savedChars=${full.length - compact.length} savedRatio=${((1 - compact.length / full.length) * 100).toFixed(1)}%`);
});

test('P0-5：SessionTitleService 同会话并发调度去重，避免重复辅助模型请求', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-title-dedup-'));
  const store = new Store(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const session = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'native' });
  let modelCalls = 0;
  const mockModel = new MockLanguageModelV3({
    doGenerate: async () => {
      modelCalls += 1;
      await new Promise(resolve => setTimeout(resolve, 60));
      return {
        content: [{ type: 'text', text: '并发标题去重测试' }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: { inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 6, text: 6, reasoning: 0 } },
        warnings: [],
      };
    },
  });
  const service = new SessionTitleService({
    store,
    models: {
      select: () => ({ id: 'm1', provider: { id: 'p1', name: 'P1', apiType: 'openai', baseUrl: 'https://x', models: ['m1'] } }),
      utility: () => ({ id: 'm1', provider: { id: 'p1', name: 'P1', apiType: 'openai', baseUrl: 'https://x', models: ['m1'] } }),
      connect: () => mockModel,
    },
    publish: () => {},
  });
  const longPrompt = '这是一段足够长的多行需求说明\n用于触发辅助模型生成会话标题并验证并发去重';
  await Promise.all([
    service.schedule(session.id, { prompt: longPrompt, answer: '好的' }),
    service.schedule(session.id, { prompt: longPrompt, answer: '好的' }),
    service.schedule(session.id, { prompt: longPrompt, answer: '好的' }),
  ]);
  assert.equal(modelCalls, 1, '同一会话在途标题生成并发调用必须去重为 1 次模型请求');
  assert.equal(store.countUtilityUsageBySession(session.id).total, 1);
});

test('P1-A：默认无硬上限（超 1200 万输入 / 250 万未命中不误停），旧账本兼容解冻与用户显式预算保留', t => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-budget-default-null-'));
  const store = new Store(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // 1. 全部任务类型的默认预算均为 null
  for (const kind of ['chat_simple', 'chat_standard', 'workflow', 'workflow_free']) {
    const def = defaultTaskBudgetLimits(kind);
    assert.equal(def.maxGenerationRequests, null);
    assert.equal(def.maxTotalInputTokens, null);
    assert.equal(def.maxUncachedInputTokens, null);
    assert.equal(def.maxCostUsd, null);
  }

  // 2. 未配置预算的正常任务超过 150 次请求、1500 万累计输入、350 万未命中输入均不被误停
  const ledger = new TaskBudgetLedger({ persistence: store });
  const ctx = { logicalTaskId: 'chat:unlimited-1', kind: 'chat_standard', sessionId: 's-unlim', harnessId: 'claude-code', modelSource: 'native', modelId: 'claude-sonnet-4-5', controlMode: 'advisory_stream' };
  for (let i = 1; i <= 150; i++) {
    const res = ledger.recordObservedUsage(ctx, {
      requestId: `req-${i}`,
      source: 'cli',
      inputTokens: 100_000,
      uncachedInputTokens: 25_000,
      cacheReadInputTokens: 75_000,
      outputTokens: 500,
      cacheReported: true,
    });
    assert.equal(res.paused, false, `第 ${i} 次请求不应因默认预算误停`);
  }
  const snap = ledger.snapshot('chat:unlimited-1');
  assert.equal(snap.limitsConfigured, false);
  assert.equal(snap.status, 'ok');
  assert.equal(snap.used.generationRequests, 150);
  assert.equal(snap.used.totalInputTokens, 15_000_000);
  assert.equal(snap.used.uncachedInputTokens, 3_750_000);
  assert.equal(snap.remaining.totalInputTokens, null, '未配置上限时不得返回虚假剩余额度');
  assert.equal(snap.remaining.uncachedInputTokens, null, '未配置上限时不得返回虚假剩余额度');

  // 3. 兼容旧账本：模拟 12M -> 18M（含 increaseHistory）-> 再次触达 18.5M 暂停的旧账本，
  //    升级后必须统一取消 Token/请求次数上限并解除暂停，同时保留检查点、原生会话绑定、历史费用与缓存统计。
  const legacySession = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: '旧12M-18M暂停恢复' });
  store.saveHarnessBinding(legacySession.id, 'claude-code', {
    externalSessionId: 'ext-legacy-12m-18m',
    lastSyncedSeq: 12,
    receiverVersion: 1,
    routeId: 'route-legacy',
  });
  const legacyDefaultPaused = {
    logicalTaskId: 'chat:legacy-default',
    kind: 'chat_standard',
    sessionId: legacySession.id,
    turnIds: ['t1', 't2'],
    taskIds: [],
    agentExecutions: 2,
    controlMode: 'enforced_pre_request',
    limits: { maxGenerationRequests: 200, maxTotalInputTokens: 18_000_000, maxUncachedInputTokens: 4_000_000, maxCostUsd: null, warningRatio: 0.75 },
    status: 'paused',
    warningDimensions: ['total_input_tokens', 'uncached_input_tokens'],
    pauseDimension: 'total_input_tokens',
    pauseReason: '旧版 12M 扩至 18M 后再次触达累计输入上限',
    checkpointId: 'ckpt-keep-me',
    requests: 190,
    totalInputTokens: 18_500_000,
    reportedInputTokens: 18_500_000,
    uncachedInputTokens: 4_200_000,
    cacheReadTokens: 14_300_000,
    cacheCreationTokens: 0,
    outputTokens: 65_000,
    knownCostSumUsd: 6.75,
    knownCostRequests: 190,
    unknownCostRequests: 0,
    usageKnownRequests: 190,
    usageUnknownRequests: 0,
    reportedCacheRequests: 190,
    unreportedCacheRequests: 0,
    breakdownCacheCounters: {},
    breakdowns: {},
    increaseHistory: [
      {
        at: '2026-12-29T10:00:00.000Z',
        addedRequests: 80,
        addedInputTokens: 6_000_000,
        addedUncachedInputTokens: 1_500_000,
        reason: '从 12M 追加至 18M',
      },
    ],
    recentRequests: [],
    settledRequests: {},
    reconciledTurns: {},
    inFlightReservations: [],
    updatedAt: new Date().toISOString(),
    revision: 3,
  };
  store.saveTaskBudgetLedger(legacyDefaultPaused);
  store.saveSessionActiveLogicalTask({
    sessionId: legacySession.id,
    logicalTaskId: 'chat:legacy-default',
    state: 'paused',
    sourceKind: 'chat_standard',
    updatedAt: new Date().toISOString(),
  });

  // 用户明确设置了 maxCostUsd 的旧账本：默认 Token 上限清除，但 maxCostUsd 暂停必须严格保留！
  const legacyUserCostPaused = {
    ...legacyDefaultPaused,
    logicalTaskId: 'chat:legacy-user-cost',
    sessionId: 's-legacy-cost',
    limits: { maxGenerationRequests: 200, maxTotalInputTokens: 18_000_000, maxUncachedInputTokens: 4_000_000, maxCostUsd: 2, warningRatio: 0.75 },
    pauseDimension: 'total_input_tokens',
    knownCostSumUsd: 6.75,
  };
  store.saveTaskBudgetLedger(legacyUserCostPaused);

  const reloaded = new TaskBudgetLedger({ persistence: store });
  const defSnap = reloaded.snapshot('chat:legacy-default');
  assert.equal(defSnap.status, 'ok', '旧版 12M->18M->再次暂停账本必须自动解除');
  assert.equal(defSnap.pauseDimension, undefined);
  assert.equal(defSnap.pauseReason, undefined);
  assert.equal(defSnap.limits.maxGenerationRequests, null);
  assert.equal(defSnap.limits.maxTotalInputTokens, null);
  assert.equal(defSnap.limits.maxUncachedInputTokens, null);
  assert.equal(defSnap.checkpointId, 'ckpt-keep-me', '必须保留原检查点');
  assert.equal(defSnap.used.generationRequests, 190, '必须保留历史请求次数');
  assert.equal(defSnap.used.totalInputTokens, 18_500_000, '必须保留历史 Token 统计');
  assert.equal(defSnap.used.uncachedInputTokens, 4_200_000, '必须保留历史未命中统计');
  assert.equal(defSnap.used.cacheReadTokens, 14_300_000, '必须保留历史缓存读取统计');
  assert.equal(defSnap.used.knownCostUsd, 6.75, '必须保留历史费用');
  assert.equal(defSnap.increaseHistory.length, 1, '必须保留历史增额审计记录');
  assert.equal(store.loadSessionActiveLogicalTask(legacySession.id)?.state, 'active', '会话逻辑任务锚点必须同步恢复 active');
  assert.equal(
    store.get('SELECT external_session_id FROM session_harness_bindings WHERE session_id=? AND harness_id=?', legacySession.id, 'claude-code')?.external_session_id,
    'ext-legacy-12m-18m',
    '原生会话绑定必须完整保留',
  );

  // 解冻后继续续接：跨过 25M 累计输入 / 6M 未命中 / 300 次请求仍不误停，且历史统计守恒累加
  const legacyCtx = {
    logicalTaskId: 'chat:legacy-default',
    kind: 'chat_standard',
    sessionId: legacySession.id,
    harnessId: 'claude-code',
    modelSource: 'native',
    modelId: 'claude-sonnet-4-5',
    controlMode: 'advisory_stream',
  };
  for (let i = 1; i <= 120; i++) {
    const obs = reloaded.recordObservedUsage(legacyCtx, {
      requestId: `legacy-cont-${i}`,
      source: 'cli',
      inputTokens: 60_000,
      uncachedInputTokens: 20_000,
      cacheReadInputTokens: 40_000,
      outputTokens: 200,
      cacheReported: true,
    });
    assert.equal(obs.paused, false, `解冻后续接第 ${i} 次请求不应误停`);
  }
  const afterContSnap = reloaded.snapshot('chat:legacy-default');
  assert.equal(afterContSnap.status, 'ok');
  assert.equal(afterContSnap.used.generationRequests, 310);
  assert.equal(afterContSnap.used.totalInputTokens, 18_500_000 + 120 * 60_000);
  assert.equal(afterContSnap.used.uncachedInputTokens, 4_200_000 + 120 * 20_000);
  assert.ok(afterContSnap.used.totalInputTokens > 25_000_000);
  assert.ok(afterContSnap.used.uncachedInputTokens > 6_000_000);

  const userCostSnap = reloaded.snapshot('chat:legacy-user-cost');
  assert.equal(userCostSnap.status, 'ok', '取消全部本地用量限制后旧 maxCostUsd 暂停必须自动解除');
  assert.equal(userCostSnap.pauseDimension, undefined);
  assert.equal(userCostSnap.limits.maxCostUsd, null);
  assert.equal(userCostSnap.limits.maxTotalInputTokens, null);
  assert.equal(userCostSnap.limits.maxUncachedInputTokens, null);
  assert.equal(userCostSnap.limits.maxGenerationRequests, null);
  assert.equal(userCostSnap.limitsConfigured, false);
});

test('P1-B：旧 Bot 仅改名(revision>1)升级清除历史默认 $2/1小时额度，保留用户显式设置的费用与时长预算', t => {
  const dirs = [];
  const makeDir = prefix => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };
  t.after(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  // 场景 1：旧 Bot 仅改名（revision=3），且已跑过 v1 标记（模拟从 2955721 升级）
  const dir1 = makeDir('creaone-bot-rename-');
  let store1 = new Store(dir1);
  store1.run(
    `UPDATE assistant_profile SET
       name='研发小助手', revision=3,
       daily_token_budget=200000, daily_call_budget=120,
       daily_duration_ms_budget=3600000, daily_cost_budget_usd=2.0,
       user_configured_cost_budget=0, user_configured_duration_budget=0
     WHERE id='default'`,
  );
  store1.run("DELETE FROM app_settings WHERE key='assistant-remove-legacy-default-budget-v2'");
  store1.run("INSERT OR REPLACE INTO app_settings(key, value_json) VALUES ('assistant-remove-token-call-budget-v1', '1')");
  store1.close();

  store1 = new Store(dir1);
  const repo1 = new PersonalAssistantRepository(store1);
  const p1 = repo1.getProfile();
  assert.equal(p1.name, '研发小助手', '用户改名必须保留');
  assert.equal(p1.dailyTokenBudget, undefined);
  assert.equal(p1.dailyCallBudget, undefined);
  assert.equal(p1.dailyDurationMsBudget, undefined);
  assert.equal(p1.dailyCostBudgetUsd, undefined);
  const home1 = repo1.ensureHomeTopic();
  repo1.recordUsageTurn({
    sessionId: home1.sessionId,
    turnId: 'bot-rename-usage-1',
    usage: { costUsd: 5.0, durationMs: 7_200_000 },
  });
  assert.equal(repo1.getDailyUsageSummary().exceeded, undefined, '已移除全部日配额字段与阻断');
  store1.close();

  // 场景 2：旧 Bot 改名且历史表含自定义费用预算（$5.5），升级迁移后全部清空且仅统计不阻断
  const dir2 = makeDir('creaone-bot-custom-cost-');
  let store2 = new Store(dir2);
  store2.run(
    `UPDATE assistant_profile SET
       name='财务助手', revision=4,
       daily_token_budget=200000, daily_call_budget=120,
       daily_duration_ms_budget=3600000, daily_cost_budget_usd=5.5,
       user_configured_cost_budget=0, user_configured_duration_budget=0
     WHERE id='default'`,
  );
  store2.run("DELETE FROM app_settings WHERE key='assistant-retire-daily-quotas-v3'");
  store2.close();

  store2 = new Store(dir2);
  const repo2 = new PersonalAssistantRepository(store2);
  const p2 = repo2.getProfile();
  assert.equal(p2.dailyTokenBudget, undefined);
  assert.equal(p2.dailyCallBudget, undefined);
  assert.equal(p2.dailyDurationMsBudget, undefined);
  assert.equal(p2.dailyCostBudgetUsd, undefined);
  const home2 = repo2.ensureHomeTopic();
  repo2.recordUsageTurn({
    sessionId: home2.sessionId,
    turnId: 'bot-cost-usage-1',
    usage: { costUsd: 6.0 },
  });
  assert.equal(repo2.getDailyUsageSummary().exceeded, undefined, '已移除全部日配额字段与阻断');
  store2.close();

  // 场景 3：旧 Bot 改名且历史表含时长与费用预算（1800000 / $1.5），迁移后统一清空
  const dir3 = makeDir('creaone-bot-custom-both-');
  let store3 = new Store(dir3);
  store3.run(
    `UPDATE assistant_profile SET
       name='值班助手', revision=5,
       daily_token_budget=200000, daily_call_budget=120,
       daily_duration_ms_budget=1800000, daily_cost_budget_usd=1.5,
       user_configured_cost_budget=0, user_configured_duration_budget=0
     WHERE id='default'`,
  );
  store3.run("DELETE FROM app_settings WHERE key='assistant-retire-daily-quotas-v3'");
  store3.close();

  store3 = new Store(dir3);
  const repo3 = new PersonalAssistantRepository(store3);
  const p3 = repo3.getProfile();
  assert.equal(p3.dailyDurationMsBudget, undefined);
  assert.equal(p3.dailyCostBudgetUsd, undefined);
  store3.close();

  // 场景 4：旧客户端写入 dailyCostBudgetUsd 被 schema strip 忽略，不会重新启用限额
  const dir4 = makeDir('creaone-bot-explicit-two-');
  let store4 = new Store(dir4);
  const repo4Init = new PersonalAssistantRepository(store4);
  repo4Init.updateProfile({ dailyCostBudgetUsd: 2.0 });
  assert.equal(repo4Init.getProfile().dailyCostBudgetUsd, undefined);
  store4.close();
});

test('P0-6：真实 SessionRouter 全场景边界回归（Skill变化、权限模式切换、切模型、网络中断未知结果与显式预算暂停恢复）', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-ctx-boundary-'));
  const initDb = new Store(home);
  initDb.saveHarnessConfig('claude-code', { executablePath: process.execPath });
  const createdSkill = initDb.saveSkill({
    name: '测试技能',
    scene: 'coding',
    contentMd: '初始技能规范内容V1',
  });
  const skillId = createdSkill.id;
  initDb.close();

  const seen = [];
  let failNetworkAfterDeliver = false;
  let runCalls = 0;

  const adapter = makeFakeClaudeAdapter(async (request, callbacks) => {
    runCalls += 1;
    seen.push({
      externalSessionId: request.externalSessionId,
      systemAppend: request.systemAppend ?? '',
      modelId: request.modelId,
      permissionMode: request.permissionMode,
      prompt: request.input.content,
    });
    callbacks.delivered?.();
    callbacks.bind(request.externalSessionId || 'native-boundary-001');
    if (failNetworkAfterDeliver) {
      failNetworkAfterDeliver = false;
      throw new Error('ECONNRESET: 网络连接意外断开');
    }
    callbacks.emit('text_delta', { delta: `ok-${runCalls}` });
  });

  const runtime = await startRuntime({ home, host: createKeychain(), externalHarnesses: [adapter] });
  t.after(async () => {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });

  const api = async (path, method = 'GET', body) => {
    const res = await fetch(`${runtime.config.baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${runtime.config.token}`, 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: await res.json() };
  };

  const session = (await api('/sessions', 'POST', {
    workspaceId: PERSONAL_WORKSPACE_ID,
    harnessId: 'claude-code',
  })).json.data;
  const base = `/sessions/${session.id}`;

  const waitTurn = async () => waitUntil(async () => {
    const events = (await api(`${base}/events`)).json.data;
    const starts = events.filter(e => e.type === 'turn_started').length;
    const ends = events.filter(e => e.type === 'turn_completed' || e.type === 'turn_error').length;
    return starts > 0 && starts === ends;
  });

  // 1. 首轮显式加载技能
  await api(`${base}/messages`, 'POST', {
    content: '首轮使用显式技能',
    harnessId: 'claude-code',
    modelId: 'claude-sonnet-4-5',
    skillIds: [skillId],
  });
  await waitTurn();
  assert.match(seen[0].systemAppend, /初始技能规范内容V1/u);

  // 2. 更新技能正文并再次显式选中：仅重投变化的 skill_active，不重复注入 scene 等未变化块
  await api('/extensions/skills', 'POST', {
    id: skillId,
    name: '测试技能',
    scene: 'coding',
    contentMd: '更新后技能规范内容V2',
  });
  await api(`${base}/messages`, 'POST', {
    content: '技能更新后续发',
    harnessId: 'claude-code',
    modelId: 'claude-sonnet-4-5',
    skillIds: [skillId],
  });
  await waitTurn();
  assert.equal(seen[1].externalSessionId, 'native-boundary-001');
  assert.match(seen[1].systemAppend, /更新后技能规范内容V2/u);

  // 3. 切换权限模式（standard -> full）：触发 permission_changed 重建上下文块
  await api(`${base}/messages`, 'POST', {
    content: '切到完整权限续发',
    harnessId: 'claude-code',
    modelId: 'claude-sonnet-4-5',
    permissionMode: 'full',
  });
  await waitTurn();
  assert.ok(seen[2].systemAppend.length > 0, '切换权限模式后必须重新确认受影响的上下文块');

  // 4. 切换模型（sonnet -> opus）：触发 route_changed，不得沿用旧模型上下文指纹
  await api(`${base}/messages`, 'POST', {
    content: '切换模型测试',
    harnessId: 'claude-code',
    modelId: 'claude-opus-4-5',
    permissionMode: 'full',
  });
  await waitTurn();
  assert.ok(seen[3].systemAppend.length > 0, '切换模型后必须重新投递完整上下文');

  // 5. 网络异常且已送达（结果未知）：不得自动重试造成重复执行；后续续发仍复用原原生会话
  failNetworkAfterDeliver = true;
  const callsBeforeErr = runCalls;
  await api(`${base}/messages`, 'POST', {
    content: '触发已送达后的网络断开',
    harnessId: 'claude-code',
    modelId: 'claude-opus-4-5',
    permissionMode: 'full',
  });
  await waitTurn();
  assert.equal(runCalls, callsBeforeErr + 1, '已送达后的网络中断严禁自动重试');
  await api(`${base}/messages`, 'POST', {
    content: '网络恢复后续发',
    harnessId: 'claude-code',
    modelId: 'claude-opus-4-5',
    permissionMode: 'full',
  });
  await waitTurn();
  assert.equal(seen.at(-1).externalSessionId, seen[3].externalSessionId || 'native-boundary-001');

  // 6. 检查诊断记录包含 permission_changed / route_changed 归因
  const diag = (await api('/app/diagnostics/runtime')).json.data;
  const turns = diag.turns.filter(item => item.sessionId === session.id);
  assert.ok(turns.some(item => item.contextDelivery?.reinjectReason === 'permission_changed'), '应记录 permission_changed 归因');
  assert.ok(turns.some(item => item.contextDelivery?.reinjectReason === 'route_changed'), '应记录 route_changed 归因');
});

test('P1-B：真实 startRuntime 币种切换全链路同步（底栏/任务预算/费用明细）与重启保持 CNY', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-currency-e2e-'));
  let runtime = await startRuntime({ home, host: createKeychain() });
  const closeRuntime = async () => {
    if (runtime) {
      await runtime.close();
      runtime = undefined;
    }
  };
  t.after(async () => {
    await closeRuntime();
    rmSync(home, { recursive: true, force: true });
  });

  const api = async (path, method = 'GET', body) => {
    const res = await fetch(`${runtime.config.baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${runtime.config.token}`, 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, json: await res.json() };
  };

  // 创建会话并在数据库写入一笔带 USD 费用快照的账本记录
  const session = (await api('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID })).json.data;
  const logicalTaskId = `chat:${session.id}:cost-e2e`;
  const tempStore = new Store(home);
  tempStore.saveTaskBudgetLedger({
    logicalTaskId,
    kind: 'chat_standard',
    sessionId: session.id,
    turnIds: ['t-e2e-1'],
    taskIds: [],
    agentExecutions: 1,
    controlMode: 'enforced_pre_request',
    limits: { maxGenerationRequests: null, maxTotalInputTokens: null, maxUncachedInputTokens: null, maxCostUsd: null, warningRatio: 0.75 },
    status: 'ok',
    warningDimensions: [],
    requests: 1,
    totalInputTokens: 100_000,
    reportedInputTokens: 100_000,
    uncachedInputTokens: 20_000,
    cacheReadTokens: 80_000,
    cacheCreationTokens: 0,
    outputTokens: 10_000,
    knownCostSumUsd: 2,
    knownCostRequests: 1,
    unknownCostRequests: 0,
    usageKnownRequests: 1,
    usageUnknownRequests: 0,
    reportedCacheRequests: 1,
    unreportedCacheRequests: 0,
    costSummary: {
      status: 'exact',
      byCurrency: {
        USD: {
          currency: 'USD', total: 2, inputCost: 1.2, outputCost: 0.8, cacheReadCost: 0, cacheWriteCost: 0,
          knownRequests: 1, partialRequests: 0, freeRequests: 0, subscriptionReferenceRequests: 0,
          sources: ['user'], hasEstimated: false, hasSubscriptionReference: false, incomplete: false,
        },
      },
      unknownRequests: 0,
      partialRequests: 0,
      hasEstimated: false,
      hasSubscriptionReference: false,
    },
    breakdownCacheCounters: {
      'main||1|creaone-native|gpt-4o': { reportedInputTokens: 100_000, reportedCacheRequests: 1, unreportedCacheRequests: 0 },
    },
    breakdowns: {
      'main||1|creaone-native|gpt-4o': {
        key: 'main||1|creaone-native|gpt-4o',
        phase: 'main',
        modelId: 'gpt-4o',
        agentExecutions: 1,
        generationRequests: 1,
        inputTokens: 100_000,
        reportedInputTokens: 100_000,
        uncachedInputTokens: 20_000,
        cacheReadTokens: 80_000,
        cacheCreationTokens: 0,
        outputTokens: 10_000,
        cacheCoverage: 'complete',
        cacheHitRate: 80,
        knownCostUsd: 2,
        costStatus: 'exact',
        costSummary: {
          status: 'exact',
          byCurrency: {
            USD: {
              currency: 'USD', total: 2, inputCost: 1.2, outputCost: 0.8, cacheReadCost: 0, cacheWriteCost: 0,
              knownRequests: 1, partialRequests: 0, freeRequests: 0, subscriptionReferenceRequests: 0,
              sources: ['user'], hasEstimated: false, hasSubscriptionReference: false, incomplete: false,
            },
          },
          unknownRequests: 0,
          partialRequests: 0,
          hasEstimated: false,
          hasSubscriptionReference: false,
        },
        usageCompleteness: 'complete',
        controlMode: 'enforced_pre_request',
      },
    },
    increaseHistory: [],
    recentRequests: [],
    settledRequests: {
      'req-1': {
        source: 'provider',
        turnId: 't-e2e-1',
        modelId: 'gpt-4o',
        inputTokens: 100_000,
        uncachedInputTokens: 20_000,
        cacheReadTokens: 80_000,
        cacheCreationTokens: 0,
        outputTokens: 10_000,
        costUsd: 2,
        costKnown: true,
        costBreakdown: {
          currency: 'USD', total: 2, inputCost: 1.2, outputCost: 0.8, cacheReadCost: 0, cacheWriteCost: 0,
          status: 'exact', billingMode: 'payg', source: 'user', verified: true,
        },
        hasUsage: true,
        cacheReported: true,
        cacheCreationReported: false,
        estimatedFallbackInputTokens: 0,
        estimatedFallbackUncachedTokens: 0,
        estimatedFallbackCostUsd: 0,
        phase: 'main',
        breakdownKey: 'main||1|creaone-native|gpt-4o',
        updatedAt: new Date().toISOString(),
      },
    },
    reconciledTurns: {},
    inFlightReservations: [],
    updatedAt: new Date().toISOString(),
    revision: 1,
  });
  tempStore.close();

  // PUT /task-budgets/:id/limits 已下线，必须返回 404
  const setLimitRes = await api(`/task-budgets/${encodeURIComponent(logicalTaskId)}/limits`, 'PUT', {
    maxCostUsd: 10,
    reason: '用户手动设置费用预算',
  });
  assert.equal(setLimitRes.status, 404);

  // 切换为人民币并设置手动汇率 7.2
  const patchRes = await api('/app/currency/config', 'PATCH', {
    displayCurrency: 'CNY',
    exchangeRateMode: 'manual',
    manualUsdToCnyRate: 7.2,
  });
  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.json.data.config.displayCurrency, 'CNY');

  // 核对底栏会话统计与任务预算均已同步返回 CNY convertedEstimate
  const sessionAfter = (await api(`/sessions/${session.id}`)).json.data;
  assert.equal(sessionAfter.stats.sessionCostSummary?.convertedEstimate?.currency, 'CNY');
  assert.equal(sessionAfter.stats.sessionCostSummary?.convertedEstimate?.total, 14.4);

  const budgetAfter = (await api(`/task-budgets/${encodeURIComponent(logicalTaskId)}`)).json.data;
  assert.equal(budgetAfter.used.costSummary?.convertedEstimate?.currency, 'CNY');
  assert.equal(budgetAfter.used.costSummary?.convertedEstimate?.total, 14.4);

  // 重启运行时验证持久化保持 CNY 与手动汇率 7.2
  await closeRuntime();
  runtime = await startRuntime({ home, host: createKeychain() });
  const reloadedConfig = (await api('/app/currency/config')).json.data;
  assert.equal(reloadedConfig.config.displayCurrency, 'CNY', '重启后必须保持人民币选择');
  assert.equal(reloadedConfig.config.manualUsdToCnyRate, 7.2, '重启后必须保持手动汇率');
  const reloadedBudget = (await api(`/task-budgets/${encodeURIComponent(logicalTaskId)}`)).json.data;
  assert.equal(reloadedBudget.limits.maxCostUsd, null, '纯统计模式不再持久化或返回费用上限');
  assert.equal(reloadedBudget.used.costSummary?.convertedEstimate?.currency, 'CNY');
});

test('任务状态补缺限定任务起点、当前审批与退出码，按实际剩余字节截取整块', () => {
  const events = [
    ['user_message', 'old', { content: '旧任务要求' }],
    ['user_message', 'start', { content: '当前任务要求' }],
    ['tool_result', 'start', { toolName: 'run_shell', ok: true, output: { exitCode: 2, timedOut: true, summary: '构建失败' } }],
    ['checkpoint_created', 'start', { checkpoint: { id: 'checkpoint-123', files: [{ filePath: '/private/path' }] } }],
    ['user_message', 'current', { content: '本轮正文' }],
  ].map(([type, turnId, payload], index) => ({ sessionId: 's', seq: index + 1, type, payload: { ...payload, turnId } }));
  const input = { events, sessionId: 's', startTurnId: 'start', currentTurnId: 'current', pending: [
    { sessionId: 's', turnId: 'start', approvalId: 'pending-a' },
    { sessionId: 'other', turnId: 'start', approvalId: 'pending-b' },
    { sessionId: 's', turnId: 'old', approvalId: 'pending-c' },
  ] };
  const workflow = {
    sessionId: 's', turnId: 'start', status: 'halted', planVersion: 2, stages: [],
    reviews: [{ planVersion: 2, round: 1, passed: false, issues: [
      { severity: 'major', id: 'bug-1', summary: '并发结果未核实' },
      { severity: 'minor', id: 'minor', summary: '格式调整' },
    ] }],
  };
  const issues = run => collectTaskState({ ...input, workflow: run, pending: [] }).open;
  assert.deepEqual(issues(workflow), ['审测待核对 bug-1 并发结果未核实']);
  assert.deepEqual(issues({ ...workflow, planVersion: 3 }), []);
  assert.deepEqual(issues({ ...workflow, status: 'cancelled' }), []);
  const text = blocks => blocks.map(block => block.content).join('\n\n');
  const blocks = buildTaskStateBlocks(input);
  assert.deepEqual(blocks.map(block => block.key), ['task_goal', 'task_open', 'task_evidence']);
  assert.match(text(blocks), /pending-a.*尚未授权/u);
  assert.match(text(blocks), /退出码 2.*超时.*构建失败/u);
  assert.match(text(blocks), /检查点 checkpoint-123/u);
  assert.doesNotMatch(text(blocks), /本轮正文|旧任务|pending-b|pending-c|private/u);
  assert.deepEqual(buildTaskStateBlocks({ ...input, maxBytes: 1 }), []);
  assert.deepEqual(buildTaskStateBlocks({ ...input, visible: [text(blocks)] }), []);
  assert.deepEqual(buildTaskStateBlocks({ ...input, pending: [] }).map(block => block.key), ['task_goal', 'task_evidence']);
  assert.ok(Buffer.byteLength(text(buildTaskStateBlocks({ ...input, maxBytes: 220 }))) <= 220);
});

test('任务状态补缺保留运行中阶段、排队工作与真实首错，忽略已作废阶段', () => {
  const events = [
    { sessionId: 's', seq: 1, type: 'user_message', payload: { turnId: 'start', content: '完成任务' } },
    {
      sessionId: 's', seq: 2, type: 'tool_result',
      payload: {
        turnId: 'start', toolName: 'run_shell', ok: false, summary: '命令执行失败或超时',
        output: {
          exitCode: 1, timedOut: false, stdout: 'ok 1\n# fail 1\n',
          stderr: '\nAssertionError: expected 2 token=secret-value\n    at retry.test.mjs:7',
        },
      },
    },
    { sessionId: 's', seq: 3, type: 'checkpoint_created', payload: { turnId: 'start', checkpoint: { files: [] } } },
  ];
  const stage = {
    phase: 'implementing', role: 'backend', round: 1, harnessId: 'claude-code', modelId: 'mock',
    summary: '',
  };
  const workflow = {
    sessionId: 's', turnId: 'start', status: 'implementing', currentPhase: 'implementing', round: 2, reviews: [],
    stages: [
      { ...stage, id: 'stage-running', status: 'running' },
      { ...stage, id: 'stage-queued', phase: 'reviewing', role: 'reviewer', status: 'queued' },
      { ...stage, id: 'stage-done', status: 'completed', summary: '已经完成' },
      { ...stage, id: 'stage-stale', status: 'running', summary: '旧尝试不应恢复', invalidatedAt: '2026-12-30T01:00:00Z' },
    ],
  };
  const items = collectTaskState({ events, sessionId: 's', startTurnId: 'start', workflow });
  assert.ok(items.open.includes('工作流当前阶段 implementing（第 2 轮）'));
  assert.ok(items.open.some(item => /阶段进行中 implementing\/backend.*stage-running.*状态待核对/u.test(item)));
  assert.ok(items.open.some(item => /阶段排队中 reviewing\/reviewer.*stage-queued.*状态待核对/u.test(item)));
  assert.doesNotMatch(items.open.join('\n'), /已经完成|旧尝试不应恢复/u);
  assert.deepEqual(items.evidence, [
    '失败：run_shell：退出码 1：AssertionError: expected 2 [已隐藏]',
    '最近检查点 事件 #3',
  ]);
});

test('任务状态补缺保留终态失败 Worker 的最新有效失败阶段', () => {
  const base = {
    phase: 'implementing', role: 'backend', round: 2, harnessId: 'codex', modelId: 'mock',
  };
  const workflow = {
    sessionId: 's', turnId: 'start', status: 'halted', currentPhase: 'halted', round: 2, planVersion: 2,
    reviews: [], errorMessage: '运行已停止',
    stages: [
      { ...base, id: 'stage-old-failed', round: 1, status: 'failed', summary: '旧尝试失败' },
      { ...base, id: 'stage-failed', status: 'failed', summary: 'TypeError: cannot read retry state' },
      { ...base, id: 'stage-completed', role: 'frontend', status: 'completed', summary: '已经完成' },
      { ...base, id: 'stage-cancelled', role: 'reviewer', status: 'cancelled', summary: '已取消' },
      { ...base, id: 'stage-stale', status: 'failed', summary: '作废失败', invalidatedAt: '2026-12-30T01:00:00Z' },
    ],
  };
  const items = collectTaskState({ sessionId: 's', startTurnId: 'start', events: [], workflow });
  assert.deepEqual(items.open, [
    '阶段失败 implementing/backend 第 2 轮（stage-failed）：TypeError: cannot read retry state',
  ]);
  assert.doesNotMatch(items.open.join('\n'), /旧尝试失败|已经完成|已取消|作废失败/u);

  const rerun = collectTaskState({
    sessionId: 's', startTurnId: 'start', events: [],
    workflow: {
      ...workflow,
      stages: [
        { ...base, id: 'stage-old-failed', round: 1, status: 'failed', summary: '旧尝试失败' },
        {
          ...base, id: 'stage-retry-completed', phase: 'fixing', status: 'completed',
          summary: '重跑成功', finishedAt: '2026-12-30T00:10:00Z',
        },
      ],
      reviews: [{
        round: 2, planVersion: 2, passed: false, finishedAt: '2026-12-30T00:11:00Z',
        issues: [{ severity: 'major', id: 'review-1', summary: '仍需修复审测问题' }],
      }],
    },
  });
  assert.deepEqual(rerun.open, ['审测待核对 review-1 仍需修复审测问题'],
    '同一角色成功重跑后只保留当前审测问题，不恢复已经解决的旧失败');
});

test('终态失败阶段按节点归并，保留并行失败、取消重跑前失败及同角色不同审测节点', () => {
  const base = {
    phase: 'implementing', role: 'backend', round: 2, harnessId: 'codex', modelId: 'mock',
  };
  const collect = (stages, nodes = []) => collectTaskState({
    sessionId: 's', startTurnId: 'start', events: [],
    workflow: {
      sessionId: 's', turnId: 'start', status: 'halted', currentPhase: 'halted', round: 2, reviews: [],
      graphSnapshot: nodes.length ? { nodes } : undefined, stages,
    },
  }).open;

  assert.deepEqual(collect([
    { ...base, id: 'frontend-failed', role: 'frontend', status: 'failed', summary: '前端编译失败' },
    { ...base, id: 'backend-failed', status: 'failed', summary: '后端测试失败' },
    { ...base, id: 'backend-retry-cancelled', status: 'cancelled', summary: '重跑已取消' },
  ]), [
    '阶段失败 implementing/frontend 第 2 轮（frontend-failed）：前端编译失败',
    '阶段失败 implementing/backend 第 2 轮（backend-failed）：后端测试失败',
  ], '并行角色失败都保留，取消重跑不抹掉此前未决失败');

  const review = {
    ...base, phase: 'reviewing', role: 'reviewer', round: 1,
  };
  const reviewNodes = [
    { id: 'check-api', role: 'custom' },
    { id: 'check-ui', role: 'custom' },
  ];
  assert.deepEqual(collect([
    { ...review, id: 'review-api', nodeId: 'check-api', status: 'failed', summary: 'API 审测失败' },
    { ...review, id: 'review-ui', nodeId: 'check-ui', status: 'failed', summary: 'UI 审测失败' },
  ], reviewNodes), [
    '阶段失败 reviewing/reviewer 第 1 轮（review-api，节点 check-api）：API 审测失败',
    '阶段失败 reviewing/reviewer 第 1 轮（review-ui，节点 check-ui）：UI 审测失败',
  ], '同角色不同 nodeId 不得互相覆盖');

  assert.deepEqual(collect([
    { ...review, id: 'review-api', nodeId: 'check-api', status: 'failed', summary: 'API 审测失败' },
    { ...review, id: 'review-ui', nodeId: 'check-ui', status: 'completed', summary: 'UI 审测通过' },
  ], reviewNodes), [
    '阶段失败 reviewing/reviewer 第 1 轮（review-api，节点 check-api）：API 审测失败',
  ], '一个审测节点完成不代表另一个节点恢复');
  assert.deepEqual(collect([
    { ...review, id: 'review-api', nodeId: 'check-api', status: 'failed', summary: 'API 审测失败' },
    { ...review, id: 'review-api-retry', nodeId: 'check-api', status: 'completed', summary: 'API 重测通过' },
  ], reviewNodes), [], '同一节点后续完成后不再恢复旧失败');
  assert.deepEqual(collect([
    { ...base, id: 'backend-legacy-failed', status: 'failed', summary: '旧版失败' },
    {
      ...base, id: 'backend-retry-completed', nodeId: 'backend-node', status: 'completed',
      summary: '重跑成功',
    },
  ], [{ id: 'backend-node', role: 'backend' }]), [],
  '缺 nodeId 的旧标准阶段与带标准节点 ID 的成功重跑属于同一执行单元');
});

test('任务状态补缺按诊断强度从 stdout 与 stderr 取证，并优先保留原始输出', () => {
  const evidence = output => collectTaskState({
    sessionId: 's',
    events: [
      { sessionId: 's', seq: 1, type: 'user_message', payload: { turnId: 't', content: '运行测试' } },
      {
        sessionId: 's', seq: 2, type: 'tool_result',
        payload: { turnId: 't', toolName: 'run_shell', ok: false, output },
      },
    ],
  }).evidence[0];
  assert.match(evidence({
    exitCode: 1, timedOut: false,
    stdout: '=== RUN TestRetry\n--- FAIL: TestRetry (0.00s)\n',
    stderr: '',
  }), /--- FAIL: TestRetry/u, '识别只在 stdout 输出的 Go 失败');
  assert.match(evidence({
    exitCode: 1, timedOut: false,
    stdout: 'Traceback (most recent call last):\n  File "retry.py", line 8\nValueError: invalid literal\n',
    stderr: '',
  }), /ValueError: invalid literal/u, '识别只在 stdout 输出的 Python 异常');
  const typescript = evidence({
    exitCode: 1, timedOut: false,
    stdout: 'src/retry.ts(12,5): error TS2322: Type number is not assignable to string',
    stderr: 'warning: error listener fallback is disabled',
  });
  assert.match(typescript, /error TS2322/u, '结构化编译错误优先于 warning');
  assert.doesNotMatch(typescript, /warning/u);
  assert.match(evidence({
    exitCode: 1, timedOut: false,
    stdout: 'Compiling retry\nthen linking',
    stderr: '',
    summary: '命令执行失败或超时',
  }), /Compiling retry/u, '缺少诊断行时先保留首条原始输出');
  const zeroSummary = evidence({
    exitCode: 1, timedOut: false,
    stdout: 'Found 0 errors, 0 warnings',
    stderr: 'ENOENT: no such file or directory, open missing.json',
  });
  assert.match(zeroSummary, /ENOENT: no such file or directory/u);
  assert.doesNotMatch(zeroSummary, /Found 0 errors/u, '零错误统计不能被当成失败证据');
  assert.match(evidence({
    exitCode: 1, timedOut: false,
    stdout: 'Compiling retry',
    stderr: '',
    errorMessage: '没有找到可用的终端程序',
  }), /没有找到可用的终端程序/u, '无结构化诊断时优先保留显式错误信息');
  const zeroWithExplicit = evidence({
    exitCode: 1, timedOut: false,
    stdout: 'Found 0 errors, 0 warnings',
    stderr: '',
    errorMessage: '没有找到可用的终端程序',
  });
  assert.match(zeroWithExplicit, /没有找到可用的终端程序/u);
  assert.doesNotMatch(zeroWithExplicit, /Found 0 errors/u);
  const zeroOnly = evidence({
    exitCode: 1, timedOut: false,
    stdout: 'Found 0 errors, 0 warnings',
    stderr: '等待终端结果',
  });
  assert.match(zeroOnly, /等待终端结果/u, '零错误统计不得抢占首条原始输出回退');
  assert.match(evidence({
    exitCode: 1, timedOut: false,
    stdout: '共 10 个错误',
    stderr: 'warning: retry delayed',
  }), /共 10 个错误/u, '中文非零错误数量不能被当成零错误过滤');
  const configKey = evidence({
    exitCode: 1, timedOut: false,
    stdout: 'Compilation failed',
    stderr: 'ENABLE_CACHE: false',
  });
  assert.match(configKey, /Compilation failed/u);
  assert.doesNotMatch(configKey, /ENABLE_CACHE/u, '全大写配置键不是 OS 错误码');
});

test('真实 Store 投影保留失败工具结果的诊断，同时不改写原始 stdout 与 stderr', t => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-recovery-output-'));
  const store = new Store(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const session = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'claude-code' });
  store.append(session.id, 'user', 'user_message', {
    sessionId: session.id, turnId: 'repair', content: '修复重试接口并跑回归',
  });
  const originalOutput = {
    exitCode: 1,
    stdout: '=== RUN TestRetry\n--- FAIL: TestRetry\n',
    stderr: 'AssertionError: expected 200 got 500 token=real-secret-value\n    at retry.test.mjs:7',
  };
  store.append(session.id, 'tool', 'tool_result', {
    sessionId: session.id, turnId: 'repair', toolName: 'run_shell', ok: false,
    summary: '命令执行失败或超时', output: originalOutput,
  });

  const raw = store.events(session.id).at(-1);
  const projected = store.conversationEvents(session.id);
  const projectedResult = projected.at(-1);
  assert.match(projectedResult.payload.output.errorMessage ?? '',
    /AssertionError: expected 200 got 500/u, '轻量投影必须保留真实 stderr 失败证据');
  assert.doesNotMatch(projectedResult.payload.output.errorMessage ?? '', /real-secret-value/u,
    '投影诊断必须在离开存储层前脱敏');
  assert.deepEqual(raw.payload.output, originalOutput,
    '投影只能生成读取副本，不得修改或截断原始业务输出');
  assert.deepEqual(collectTaskState({
    events: projected, sessionId: session.id, startTurnId: 'repair',
    currentTurnId: 'continue', currentContent: '继续处理',
  }).evidence, ['失败：run_shell：退出码 1：AssertionError: expected 200 got 500 [已隐藏]']);
});

test('#1 & S3：任务意图判定两级线性扫描消除指数递归（50/100/1000 行 P50/P95 与语义边界）', async () => {
  const { execFileSync } = await import('node:child_process');
  const script = `
    import { performance } from 'node:perf_hooks';
    import { collectTaskState } from './src/runtime/task-state-recovery.ts';
    const makeList = n => Array.from({ length: n }, (_, i) => '核对条目 ' + i + '，检查字段；并且再确认格式').join('\\n');
    const measure = n => {
      const content = makeList(n);
      const events = [
        { id: 'u1', sessionId: 's1', seq: 1, role: 'user', type: 'user_message', payload: { turnId: 't1', content }, createdAt: '2026-12-30T00:00:00Z' },
        { id: 'a1', sessionId: 's1', seq: 2, role: 'assistant', type: 'turn_completed', payload: { turnId: 't1', finishReason: 'stop' }, createdAt: '2026-12-30T00:00:01Z' },
      ];
      const samples = [];
      for (let r = 0; r < 5; r++) {
        const start = performance.now();
        collectTaskState({ events, sessionId: 's1', startTurnId: 't1', currentTurnId: 't2', currentContent: '继续处理' });
        samples.push(performance.now() - start);
      }
      samples.sort((a, b) => a - b);
      return { p50: samples[2], p95: samples[4] };
    };
    const r50 = measure(50);
    const r100 = measure(100);
    const r1000 = measure(1000);
    console.log(JSON.stringify({ r50, r100, r1000 }));
  `;
  const raw = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 15_000,
  });
  const stats = JSON.parse(raw.trim());
  assert.ok(stats.r1000.p95 < 500, `1000 行输入 P95 应远低于 500ms，实测 ${JSON.stringify(stats)}`);

  // 边界语义验证
  const runCase = (first, follow = '继续处理') => collectTaskState({
    events: [
      { id: 'u1', sessionId: 's1', seq: 1, role: 'user', type: 'user_message', payload: { turnId: 't1', content: '做一份周报' }, createdAt: '2026-12-30T00:00:00Z' },
      { id: 'u2', sessionId: 's1', seq: 2, role: 'user', type: 'user_message', payload: { turnId: 't2', content: first }, createdAt: '2026-12-30T00:00:01Z' },
    ],
    sessionId: 's1',
    startTurnId: 't1',
    currentTurnId: 't3',
    currentContent: follow,
  });
  // “取消当前测试任务，不再做”判为纯撤回（关闭原业务段，不进入恢复目标）
  assert.deepEqual(runCase('取消当前测试任务，不再做').goal, []);
  // 单独“暂停”不是撤回，保留原目标
  assert.ok(runCase('暂停').goal.length >= 1);
  // “取消英文报告并改做中文日报”判为替换，仅保留新目标
  const replaced = runCase('取消英文报告，改做中文日报');
  assert.ok(replaced.goal.some(line => line.includes('中文日报')));
  assert.ok(replaced.goal.every(line => !line.includes('做一份周报')));
  // “停止自动发送”是产品功能描述而非撤回
  assert.ok(runCase('停止自动发送').goal.some(line => line.includes('停止自动发送')));
});

test('#2：默认轻量投影跳过失败 stdout/stderr 诊断提取，按需 hydrate 可无损补齐', t => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-lightweight-projection-'));
  const store = new Store(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const session = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'claude-code' });
  store.append(session.id, 'user', 'user_message', {
    sessionId: session.id, turnId: 't1', content: '执行构建并检查',
  });
  store.append(session.id, 'tool', 'tool_result', {
    sessionId: session.id, turnId: 't1', toolName: 'run_shell', ok: false,
    summary: '构建失败',
    output: {
      exitCode: 1,
      stdout: 'step 1\n',
      stderr: 'TypeError: cannot read token=super-secret-value\n    at build.mjs:12',
    },
  });

  // 传 includeFailureDiagnostics: false 时跳过 stderr 诊断提取，但保留摘要与退出码
  const light = store.conversationEvents(session.id, 0, { includeFailureDiagnostics: false });
  const toolEvent = light.at(-1);
  assert.equal(toolEvent.payload.summary, '构建失败');
  assert.equal(toolEvent.payload.output.exitCode, 1);
  assert.equal(toolEvent.payload.output.errorMessage, undefined);

  // 按需补齐时对失败事件批量提取并脱敏
  store.hydrateConversationFailureDiagnostics(session.id, light, { afterSeq: 0 });
  assert.match(toolEvent.payload.output.errorMessage ?? '', /TypeError: cannot read/u);
  assert.doesNotMatch(toolEvent.payload.output.errorMessage ?? '', /super-secret-value/u);
});
