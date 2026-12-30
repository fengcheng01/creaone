import { handoffMeasurements } from '../src/runtime/request-footprint.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MockLanguageModelV3 } from 'ai/test';
import { createKeychain } from '../electron/keychain.ts';
import { ContextDeliveryTracker, contextBlockDigest } from '../src/runtime/context-delivery.ts';
import { TASK_STATE_MAX_BYTES, buildTaskStateBlocks, collectTaskState } from '../src/runtime/task-state-recovery.ts';
import { ClaudeCodeAdapter } from '../src/runtime/harnesses/claude-code-adapter.ts';
import { CodexAdapter } from '../src/runtime/harnesses/codex-adapter.ts';
import { SessionTitleService } from '../src/runtime/session-title.ts';
import { startRuntime } from '../src/runtime/server.ts';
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

function makeFakeClaudeAdapter(onRun, options = {}) {
  return {
    id: 'claude-code',
    name: 'Mock Claude Code',
    kind: 'cli',
    capabilities: {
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
    },
    async probe() {
      return {
        id: 'claude-code',
        name: 'Mock Claude Code',
        available: true,
        authenticated: true,
        nativeAuthenticated: true,
        defaultModel: 'claude-sonnet-4-5',
        models: [
          { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', isDefault: true },
          { id: 'claude-opus-4-5', name: 'Claude Opus 4.5' },
        ],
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
    seq('turn_instruction', { turnId: 't2', content: '补一条并发回归测试 sk-test-SECRET-NEVER-LEAK' }),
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
  assert.equal(userCostSnap.status, 'paused', '用户明确设置的 maxCostUsd 暂停必须保留');
  assert.equal(userCostSnap.pauseDimension, 'cost_usd');
  assert.equal(userCostSnap.limits.maxCostUsd, 2);
  assert.equal(userCostSnap.limits.maxTotalInputTokens, null);
  assert.equal(userCostSnap.limits.maxUncachedInputTokens, null);
  assert.equal(userCostSnap.limits.maxGenerationRequests, null);

  // 4. 用户通过 configureBudget 主动调高/清除费用预算后恢复正常
  const cleared = reloaded.configureBudget('chat:legacy-user-cost', { maxCostUsd: null });
  assert.equal(cleared.status, 'ok');
  assert.equal(cleared.limitsConfigured, false);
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
  assert.equal(p1.dailyTokenBudget, null);
  assert.equal(p1.dailyCallBudget, null);
  assert.equal(p1.dailyDurationMsBudget, null, 'revision>1 的历史默认 1 小时限制也必须清除');
  assert.equal(p1.dailyCostBudgetUsd, null, 'revision>1 的历史默认 $2 限制也必须清除');
  const home1 = repo1.ensureHomeTopic();
  repo1.recordUsageTurn({
    sessionId: home1.sessionId,
    turnId: 'bot-rename-usage-1',
    usage: { costUsd: 5.0, durationMs: 7_200_000 },
  });
  assert.equal(repo1.getDailyUsageSummary().exceeded, false, '清除历史默认额度后 $5/2小时不应触发阻断');
  store1.close();

  // 场景 2：旧 Bot 改名且用户曾显式设置非默认费用预算（$5.5）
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
  store2.run("DELETE FROM app_settings WHERE key='assistant-remove-legacy-default-budget-v2'");
  store2.close();

  store2 = new Store(dir2);
  const repo2 = new PersonalAssistantRepository(store2);
  const p2 = repo2.getProfile();
  assert.equal(p2.dailyTokenBudget, null);
  assert.equal(p2.dailyCallBudget, null);
  assert.equal(p2.dailyDurationMsBudget, null);
  assert.equal(p2.dailyCostBudgetUsd, 5.5, '用户显式设置的非默认费用预算必须保留');
  const home2 = repo2.ensureHomeTopic();
  repo2.recordUsageTurn({
    sessionId: home2.sessionId,
    turnId: 'bot-cost-usage-1',
    usage: { costUsd: 6.0 },
  });
  assert.equal(repo2.getDailyUsageSummary().exceeded, true, '超过用户设置的 $5.5 仍必须触发预算判定');
  store2.close();

  // 场景 3：旧 Bot 改名且用户曾显式设置非默认时长预算（1800000）与费用预算（$1.5）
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
  store3.run("DELETE FROM app_settings WHERE key='assistant-remove-legacy-default-budget-v2'");
  store3.close();

  store3 = new Store(dir3);
  const repo3 = new PersonalAssistantRepository(store3);
  const p3 = repo3.getProfile();
  assert.equal(p3.dailyDurationMsBudget, 1_800_000, '用户显式设置的非默认时长预算必须保留');
  assert.equal(p3.dailyCostBudgetUsd, 1.5, '用户显式设置的非默认费用预算必须保留');
  store3.close();

  // 场景 4：升级后用户主动配置恰好等于历史默认值的 dailyCostBudgetUsd=2.0，重跑迁移也必须保留
  const dir4 = makeDir('creaone-bot-explicit-two-');
  let store4 = new Store(dir4);
  const repo4Init = new PersonalAssistantRepository(store4);
  repo4Init.updateProfile({ dailyCostBudgetUsd: 2.0 });
  const flagRow = store4.get('SELECT user_configured_cost_budget AS flag FROM assistant_profile WHERE id=?', 'default');
  assert.equal(flagRow?.flag, 1, '用户主动设置 $2.0 时必须标记 user_configured_cost_budget=1');
  store4.run("DELETE FROM app_settings WHERE key='assistant-remove-legacy-default-budget-v2'");
  store4.close();

  store4 = new Store(dir4);
  const repo4 = new PersonalAssistantRepository(store4);
  assert.equal(repo4.getProfile().dailyCostBudgetUsd, 2.0, '用户显式设置的 $2.0 在重跑迁移后仍必须保留');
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

  // 通过 PUT /task-budgets/:id/limits 设置费用预算
  const setLimitRes = await api(`/task-budgets/${encodeURIComponent(logicalTaskId)}/limits`, 'PUT', {
    maxCostUsd: 10,
    reason: '用户手动设置费用预算',
  });
  assert.equal(setLimitRes.status, 200);
  assert.equal(setLimitRes.json.data.limitsConfigured, true);
  assert.equal(setLimitRes.json.data.limits.maxCostUsd, 10);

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
  assert.equal(reloadedBudget.limits.maxCostUsd, 10, '重启后必须保留用户设置的费用预算');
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
