/**
 * 后端 MCP / Skill 统计准确性合成回归测试：
 * 1. 覆盖三种真实 MCP 命名结构（Codex `mcp_tool`、Host Bridge 共享 MCP、内置自定义 UUID MCP），并过滤内部编排工具；
 * 2. 验证 `Store.historyPage` 对延后轮次返回完整轮次级能力摘要（不受首屏分页裁剪影响）；
 * 3. 验证 `SessionRouter` 仅在 `callbacks.delivered()` 真正送达后才落库并发布 `skills_loaded`（带 `status: 'delivered'`）。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { aggregateToolCallCapabilities, resolveToolMcpMeta } from '../src/shared/mcp-tool-meta.ts';
import { AcpAdapter } from '../src/runtime/harnesses/acp-adapter.ts';
import { SessionHostTools } from '../src/runtime/session-host-tools.ts';
import { SessionRouter } from '../src/runtime/harnesses/session-router.ts';
import { Store } from '../src/storage/db.ts';

const noopHost = {
  encrypt: value => Buffer.from(value, 'utf8').toString('base64'),
  decrypt: value => Buffer.from(value, 'base64').toString('utf8'),
};

test('resolveToolMcpMeta 识别 Codex mcp_tool、Host Bridge 共享 MCP 与内置自定义 UUID MCP，并过滤内部编排工具', () => {
  const customUuid = '550e8400-e29b-41d4-a716-446655440000';
  const serverNames = new Map([[customUuid, '业务工单 MCP']]);
  const bridgeMap = new Map([
    [
      'mcp__a1b2c3d4e5f6__query_tickets',
      { source: 'bridge', serverId: customUuid, serverName: '业务工单 MCP', toolName: 'query_tickets' },
    ],
  ]);

  // 1. Codex 普通外部 MCP
  assert.deepEqual(
    resolveToolMcpMeta({
      toolName: 'mcp_tool',
      args: { type: 'mcpToolCall', server: 'github', tool: 'search_issues' },
      resolveBridge: name => bridgeMap.get(name),
      resolveServerName: id => serverNames.get(id),
    }),
    { source: 'external', serverName: 'github', toolName: 'search_issues' },
  );

  // 2. Codex 经 Host Bridge 转发的共享 MCP
  assert.deepEqual(
    resolveToolMcpMeta({
      toolName: 'mcp_tool',
      args: { type: 'mcpToolCall', server: 'creaone-orchestrator', tool: 'mcp__a1b2c3d4e5f6__query_tickets' },
      resolveBridge: name => bridgeMap.get(name),
      resolveServerName: id => serverNames.get(id),
    }),
    { source: 'bridge', serverId: customUuid, serverName: '业务工单 MCP', toolName: 'query_tickets' },
  );

  // 3. Claude Code 经 Host Bridge 转发的共享 MCP
  assert.deepEqual(
    resolveToolMcpMeta({
      toolName: 'mcp__creaone-orchestrator__mcp__a1b2c3d4e5f6__query_tickets',
      resolveBridge: name => bridgeMap.get(name),
      resolveServerName: id => serverNames.get(id),
    }),
    { source: 'bridge', serverId: customUuid, serverName: '业务工单 MCP', toolName: 'query_tickets' },
  );

  // 4. 内置自定义 UUID MCP 解析为真实可读名称
  assert.deepEqual(
    resolveToolMcpMeta({
      toolName: `mcp__${customUuid}__query_tickets`,
      resolveServerName: id => serverNames.get(id),
    }),
    { source: 'native', serverId: customUuid, serverName: '业务工单 MCP', toolName: 'query_tickets' },
  );

  // 5. OMP / ACP 扁平化共享 MCP 工具名与直接上报裸桥接工具名
  assert.deepEqual(
    resolveToolMcpMeta({
      toolName: 'mcp__creaone_orchestrator_mcp_a1b2c3d4e5f6_query_tickets',
      resolveBridge: name => (name === 'mcp__a1b2c3d4e5f6__query_tickets' ? bridgeMap.get(name) : undefined),
    }),
    { source: 'bridge', serverId: customUuid, serverName: '业务工单 MCP', toolName: 'query_tickets' },
  );
  assert.deepEqual(
    resolveToolMcpMeta({
      toolName: 'creaone-orchestrator_mcp__a1b2c3d4e5f6__query_tickets',
      resolveBridge: name => bridgeMap.get(name),
    }),
    { source: 'bridge', serverId: customUuid, serverName: '业务工单 MCP', toolName: 'query_tickets' },
  );
  assert.deepEqual(
    resolveToolMcpMeta({
      toolName: 'creaone-orchestrator_mcp_a1b2c3d4e5f6_query_tickets',
      resolveBridge: name => (name === 'mcp__a1b2c3d4e5f6__query_tickets' ? bridgeMap.get(name) : undefined),
    }),
    { source: 'bridge', serverId: customUuid, serverName: '业务工单 MCP', toolName: 'query_tickets' },
  );
  // 直接上报裸桥接工具名（无桥接映射表时也不得暴露 12 位哈希）
  assert.deepEqual(
    resolveToolMcpMeta({ toolName: 'mcp__a1b2c3d4e5f6__query_tickets' }),
    { source: 'bridge', serverName: '共享 MCP', toolName: 'query_tickets' },
  );
  assert.deepEqual(
    resolveToolMcpMeta({ toolName: 'mcp_a1b2c3d4e5f6_query_tickets' }),
    { source: 'bridge', serverName: '共享 MCP', toolName: 'query_tickets' },
  );
  // ACP 通过 args.serverName 上报的常规外部 MCP
  assert.deepEqual(
    resolveToolMcpMeta({ toolName: 'search_issues', args: { serverName: 'linear' } }),
    { source: 'external', serverName: 'linear', toolName: 'search_issues' },
  );

  // 6. 内部编排工具（含 OMP/ACP 扁平化命名与带哈希前缀的编排工具）必须被过滤
  assert.equal(resolveToolMcpMeta({ toolName: 'mcp__creaone-orchestrator__read_session_history' }), undefined);
  assert.equal(resolveToolMcpMeta({ toolName: 'mcp__creaone_orchestrator_mcp_a1b2c3d4e5f6__read_session_history' }), undefined);
  assert.equal(resolveToolMcpMeta({ toolName: 'mcp__creaone_orchestrator_dispatch_task' }), undefined);
  assert.equal(resolveToolMcpMeta({ toolName: 'creaone-orchestrator_read_session_history' }), undefined);
  assert.equal(
    resolveToolMcpMeta({
      toolName: 'mcp_tool',
      args: { type: 'mcpToolCall', server: 'creaone-orchestrator', tool: 'dispatch_task' },
    }),
    undefined,
  );
});

test('SessionHostTools.resolveBridgeMcp 支持精确名、扁平化名与唯一 12 位哈希前缀反查', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-bridge-meta-'));
  const store = new Store(home);
  t.after(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const session = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: '桥接反查测试' });
  const fakeMcp = {
    async tools() {
      return [
        {
          name: 'mcp__srv_ticket__query_order_list',
          bridgeName: 'mcp__abcdef012345__query__order_list',
          description: '查询订单',
          inputSchema: { type: 'object', properties: {} },
          serverId: 'srv-ticket-uuid',
          serverName: '工单中心 MCP',
          rawName: 'query__order_list',
          riskLevel: 'L1',
          target: '工单中心 MCP / query__order_list',
          redact: v => v,
          fastsh: false,
          execute: async () => ({}),
        },
      ];
    },
  };
  const hostTools = new SessionHostTools({
    store, snapshots: { home }, browser: {}, mcp: fakeMcp, gate: {}, publish: () => {},
  });
  await hostTools.sharedTools({
    sessionId: session.id,
    turnId: 't-bridge',
    masterHarness: 'codex',
    depth: 0,
    toolGroups: [],
    signal: new AbortController().signal,
    stillActive: () => true,
  });

  const expected = {
    source: 'bridge',
    serverId: 'srv-ticket-uuid',
    serverName: '工单中心 MCP',
    toolName: 'query__order_list',
  };
  assert.deepEqual(hostTools.resolveBridgeMcp('mcp__abcdef012345__query__order_list'), expected);
  assert.deepEqual(hostTools.resolveBridgeMcp('mcp_abcdef012345_query_order_list'), expected);
  assert.deepEqual(hostTools.resolveBridgeMcp('mcp_abcdef012345_query_order'), expected);
});

test('运行中长轮次生成延后摘要时精确记录 coveredCallIds 供重开会话后增量合并', t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-live-deferred-'));
  const store = new Store(home);
  t.after(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const session = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: '运行中长轮次' });
  const turnId = 'live-heavy-turn';
  store.append(session.id, 'user', 'user_message', { turnId, content: '持续排查' });
  store.append(session.id, 'system', 'turn_started', { sessionId: session.id, turnId, harnessId: 'codex' });
  // 写入 5 对工具事件（10 条 > heavyToolThreshold: 8），且不写入 turn_completed（模拟运行中）
  const calls = [
    { callId: 'c-mcp-1', toolName: 'mcp_tool', args: { type: 'mcpToolCall', server: 'github', tool: 'list_prs' } },
    { callId: 'c-mcp-2', toolName: 'mcp__creaone_orchestrator_mcp_a1b2c3d4e5f6_query_docs', args: {} },
    { callId: 'c-internal', toolName: 'mcp__creaone_orchestrator_dispatch_task', args: {} },
    { callId: 'c-skill', toolName: 'Skill', args: { skill: 'trace-bug' } },
    { callId: 'c-read', toolName: 'read_file', args: { path: 'a.ts' } },
  ];
  for (const call of calls) {
    store.append(session.id, 'tool', 'tool_call', { sessionId: session.id, turnId, riskLevel: 'L1', ...call });
    store.append(session.id, 'tool', 'tool_result', {
      sessionId: session.id, turnId, callId: call.callId, toolName: call.toolName, ok: true, summary: '完成', output: null, durationMs: 5,
    });
  }

  const page = store.historyPage(session.id, undefined, true, { inlineToolThreshold: 4, heavyToolThreshold: 8 });
  const summary = page.deferredActivityTurns?.[turnId];
  assert.ok(summary?.capabilities, '运行中长轮次应生成延后摘要');
  assert.deepEqual(summary.capabilities.coveredCallIds, ['c-mcp-1', 'c-mcp-2', 'c-skill']);
  assert.equal(summary.capabilities.mcps.length, 2);
  assert.deepEqual(summary.capabilities.engineSkills, [{ name: 'trace-bug', count: 1 }]);
});

test('Store.historyPage 为延后轮次返回全量能力摘要（含 UUID 映射、Codex mcp_tool、共享 MCP 与外部 Skill）', t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-deferred-cap-'));
  const store = new Store(home);
  t.after(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
  });

  const savedServer = store.saveMcpServer({
    name: '订单中心 MCP',
    transport: 'http',
    url: 'http://127.0.0.1:9999/mcp',
    enabled: true,
    riskLevel: 'L1',
  }, noopHost);
  const session = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: '长历史能力统计' });
  const turnId = 'heavy-turn-1';

  store.append(session.id, 'user', 'user_message', { turnId, content: '排查订单问题' });
  store.append(session.id, 'system', 'turn_started', { sessionId: session.id, turnId, harnessId: 'codex' });
  // 写入 6 对工具事件（触发 inlineToolThreshold: 4）
  const calls = [
    { toolName: `mcp__${savedServer.id}__get_order`, args: {} },
    {
      toolName: 'mcp_tool',
      args: { type: 'mcpToolCall', server: 'creaone-orchestrator', tool: `mcp__${savedServer.id}__list_items` },
    },
    {
      toolName: 'mcp_tool',
      args: { type: 'mcpToolCall', server: 'github', tool: 'get_pr' },
    },
    { toolName: 'mcp__creaone-orchestrator__dispatch_task', args: {} },
    { toolName: 'Skill', args: { skill: 'order-diagnose' } },
    { toolName: 'read_file', args: { path: 'README.md' } },
  ];
  calls.forEach((call, index) => {
    const callId = `call-${index}`;
    store.append(session.id, 'tool', 'tool_call', { sessionId: session.id, turnId, callId, riskLevel: 'L1', ...call });
    store.append(session.id, 'tool', 'tool_result', {
      sessionId: session.id, turnId, callId, toolName: call.toolName, ok: true, summary: '完成', output: null, durationMs: 10,
    });
  });
  store.append(session.id, 'assistant', 'assistant_message', { turnId, content: '排查完成' });
  store.append(session.id, 'system', 'turn_completed', { sessionId: session.id, turnId });

  const page = store.historyPage(session.id, undefined, true, { inlineToolThreshold: 4, heavyToolThreshold: 8 });
  const summary = page.deferredActivityTurns?.[turnId];
  assert.ok(summary, '应触发延后加载摘要');
  assert.ok(summary.capabilities, '延后摘要应携带完整能力统计');

  const orderMcp = summary.capabilities.mcps.find(item => item.serverId === savedServer.id);
  assert.ok(orderMcp);
  assert.equal(orderMcp.serverName, '订单中心 MCP');
  assert.equal(orderMcp.totalCount, 2);

  const githubMcp = summary.capabilities.mcps.find(item => item.serverName === 'github');
  assert.ok(githubMcp);
  assert.equal(githubMcp.totalCount, 1);

  assert.equal(summary.capabilities.mcps.some(item => item.serverName === 'creaone-orchestrator'), false);
  assert.deepEqual(summary.capabilities.engineSkills, [{ name: 'order-diagnose', count: 1 }]);

  // 确认纯聚合函数与 db 结果一致
  const direct = aggregateToolCallCapabilities(
    calls.map((call, index) => ({ ...call, callId: `call-${index}` })),
    id => (id === savedServer.id ? savedServer.name : undefined),
  );
  assert.deepEqual(direct, summary.capabilities);
});

test('SessionRouter 外部轮次未送达时不发布 skills_loaded，仅在 delivered 后落库并标记 delivered', { timeout: 10_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-skill-delivered-'));
  const store = new Store(home);
  const savedSkill = store.saveSkill({
    name: '发布核对',
    scene: 'coding',
    contentMd: '必须逐项核对发布清单',
  });
  store.setSkillEnabled(savedSkill.id, true, undefined, true);

  const events = [];
  let shouldDeliver = false;
  let skillsLoadedBeforeDeliver = false;
  const fakeExternal = {
    id: 'codex',
    name: 'Codex',
    kind: 'cli',
    capabilities: { canBeMaster: false },
    async run(_request, callbacks) {
      if (!shouldDeliver) {
        throw new Error('模拟交接/连接失败，未送达');
      }
      skillsLoadedBeforeDeliver = events.some(event => event.type === 'skills_loaded');
      callbacks.delivered?.();
      callbacks.emit('text_delta', { delta: '已收到并完成' });
    },
  };
  const router = new SessionRouter({
    store,
    native: { id: 'creaone-native', name: '内置', capabilities: {}, loop: { isActive: () => false, close: async () => {} } },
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
    await router.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });

  const session = store.createSession({
    workspaceId: PERSONAL_WORKSPACE_ID,
    harnessId: 'codex',
    scene: 'coding',
    title: '送达时机验证',
  });

  // 场景 1：未送达即失败 -> 不应有任何 skills_loaded 事件落库或发布
  const failedTurn = router.start(session.id, { content: '测试失败不送达' });
  await failedTurn.ready;
  for (let i = 0; i < 100; i++) {
    if (events.some(event => event.type === 'turn_error')) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(events.some(event => event.type === 'skills_loaded'), false);
  const failedHistory = store.historyPage(session.id);
  assert.equal(failedHistory.events.some(event => event.type === 'skills_loaded'), false);

  // 场景 2：调用 delivered() 后 -> 才落库并发布带 status: 'delivered' 的 skills_loaded
  events.length = 0;
  shouldDeliver = true;
  const okTurn = router.start(session.id, { content: '测试正常送达' });
  await okTurn.ready;
  for (let i = 0; i < 100; i++) {
    if (events.some(event => event.type === 'turn_completed')) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(skillsLoadedBeforeDeliver, false);
  const loadedEvent = events.find(event => event.type === 'skills_loaded');
  assert.ok(loadedEvent, 'delivered 后应发布 skills_loaded');
  assert.equal(loadedEvent.payload.skills[0].name, '发布核对');
  assert.equal(loadedEvent.payload.skills[0].status, 'delivered');

  const okHistory = store.historyPage(session.id);
  assert.equal(okHistory.events.some(event => event.type === 'skills_loaded'), true);
});

test('AcpAdapter 回调不提前生成错误 mcp 元数据，交由统一解析器映射裸桥接工具名与 _meta 服务名', () => {
  const customUuid = '550e8400-e29b-41d4-a716-446655440000';
  const bridgeMap = new Map([
    [
      'mcp__a1b2c3d4e5f6__query_tickets',
      { source: 'bridge', serverId: customUuid, serverName: '业务工单 MCP', toolName: 'query_tickets' },
    ],
  ]);
  const adapter = new AcpAdapter({
    id: 'acp-test',
    name: 'ACP 测试',
    command: 'acp-test',
    args: [],
    defaultModel: 'default',
    enabled: true,
    readEnv: () => ({}),
  });
  const emitted = [];
  const calls = new Map();
  const callbacks = { emit: (type, payload) => emitted.push({ type, payload }) };

  // 1. 裸桥接工具名：ACP 不应提前写入 source: 'external' 的 mcp 字段
  adapter.update(
    calls,
    callbacks,
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'acp-call-1',
      name: 'mcp__a1b2c3d4e5f6__query_tickets',
      rawInput: { status: 'open' },
      status: 'in_progress',
    },
    process.cwd(),
  );
  const firstCall = emitted.find(event => event.type === 'tool_call' && event.payload.callId === 'acp-call-1');
  assert.ok(firstCall);
  assert.equal(firstCall.payload.mcp, undefined, 'AcpAdapter 不应提前构造覆盖性的 mcp 字段');
  assert.deepEqual(
    resolveToolMcpMeta({
      toolName: firstCall.payload.toolName,
      args: firstCall.payload.args,
      existing: firstCall.payload.mcp,
      resolveBridge: name => bridgeMap.get(name),
    }),
    { source: 'bridge', serverId: customUuid, serverName: '业务工单 MCP', toolName: 'query_tickets' },
  );

  // 2. _meta.serverName 应透传至 args.serverName，由统一解析器识别为外部 MCP
  adapter.update(
    calls,
    callbacks,
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'acp-call-2',
      name: 'search_issues',
      _meta: { serverName: 'linear' },
      rawInput: { q: 'bug' },
      status: 'in_progress',
    },
    process.cwd(),
  );
  const secondCall = emitted.find(event => event.type === 'tool_call' && event.payload.callId === 'acp-call-2');
  assert.ok(secondCall);
  assert.equal(secondCall.payload.mcp, undefined);
  assert.equal(secondCall.payload.args.serverName, 'linear');
  assert.deepEqual(
    resolveToolMcpMeta({
      toolName: secondCall.payload.toolName,
      args: secondCall.payload.args,
      existing: secondCall.payload.mcp,
    }),
    { source: 'external', serverName: 'linear', toolName: 'search_issues' },
  );

  // 3. 历史错误标为 external 且服务名为 12 位哈希时，resolveToolMcpMeta 仍能纠正回桥接真实名称
  assert.deepEqual(
    resolveToolMcpMeta({
      toolName: 'mcp__a1b2c3d4e5f6__query_tickets',
      existing: { source: 'external', serverName: 'a1b2c3d4e5f6', toolName: 'query_tickets' },
      resolveBridge: name => bridgeMap.get(name),
    }),
    { source: 'bridge', serverId: customUuid, serverName: '业务工单 MCP', toolName: 'query_tickets' },
  );
});

test('aggregateToolCallCapabilities 与 Store.historyPage 对相同 callId 的重复 tool_call 事件按 callId 去重', t => {
  const direct = aggregateToolCallCapabilities([
    {
      callId: 'dup-1',
      toolName: 'mcp_tool',
      args: { type: 'mcpToolCall', server: 'github', tool: 'list_prs' },
    },
    {
      callId: 'dup-1',
      toolName: 'mcp_tool',
      args: { type: 'mcpToolCall', server: 'github', tool: 'list_prs' },
    },
    { callId: 'dup-sk', toolName: 'Skill', args: { skill: 'trace-bug' } },
    { callId: 'dup-sk', toolName: 'Skill', args: { skill: 'trace-bug' } },
  ]);
  assert.deepEqual(direct.mcps, [
    { serverName: 'github', source: 'external', totalCount: 1, tools: [{ name: 'list_prs', count: 1 }] },
  ]);
  assert.deepEqual(direct.engineSkills, [{ name: 'trace-bug', count: 1 }]);
  assert.deepEqual(direct.coveredCallIds, ['dup-1', 'dup-sk']);

  // 验证 Store.historyPage 延后摘要同样按 callId 去重
  const home = mkdtempSync(join(tmpdir(), 'creaone-dedup-cap-'));
  const store = new Store(home);
  t.after(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const session = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: '重复 callId 去重' });
  const turnId = 'dup-turn';
  store.append(session.id, 'user', 'user_message', { turnId, content: '测试去重' });
  store.append(session.id, 'system', 'turn_started', { sessionId: session.id, turnId, harnessId: 'codex' });
  // 同一 callId 重复写入两次，外加其他工具凑满延后阈值
  for (let i = 0; i < 2; i++) {
    store.append(session.id, 'tool', 'tool_call', {
      sessionId: session.id, turnId, callId: 'dup-mcp', riskLevel: 'L1',
      toolName: 'mcp_tool', args: { type: 'mcpToolCall', server: 'github', tool: 'get_pr' },
    });
  }
  for (let i = 0; i < 4; i++) {
    const cid = `fill-${i}`;
    store.append(session.id, 'tool', 'tool_call', {
      sessionId: session.id, turnId, callId: cid, riskLevel: 'L1', toolName: 'read_file', args: { path: `f${i}.ts` },
    });
    store.append(session.id, 'tool', 'tool_result', {
      sessionId: session.id, turnId, callId: cid, toolName: 'read_file', ok: true, summary: '完成', output: null, durationMs: 1,
    });
  }
  store.append(session.id, 'assistant', 'assistant_message', { turnId, content: '完成' });
  store.append(session.id, 'system', 'turn_completed', { sessionId: session.id, turnId });

  const page = store.historyPage(session.id, undefined, true, { inlineToolThreshold: 4, heavyToolThreshold: 8 });
  const summary = page.deferredActivityTurns?.[turnId]?.capabilities;
  assert.ok(summary);
  assert.equal(summary.mcps.length, 1);
  assert.equal(summary.mcps[0].totalCount, 1);
  assert.deepEqual(summary.coveredCallIds, ['dup-mcp']);
});

test('resolveToolMcpMeta 区分 Host Bridge 电脑操作/工作浏览器 与 第三方同名外部 MCP', () => {
  const resolveBridge = name => {
    if (name === 'desktop_observe') {
      return { source: 'computer_use', serverId: 'creaone-computer-use', serverName: 'CreaOne 电脑操作', toolName: name };
    }
    if (name === 'browser_open') {
      return { source: 'work_browser', serverId: 'creaone-work-browser', serverName: 'CreaOne 工作浏览器', toolName: name };
    }
    return undefined;
  };
  assert.deepEqual(
    resolveToolMcpMeta({ toolName: 'mcp__creaone-orchestrator__desktop_observe', resolveBridge }),
    { source: 'computer_use', serverId: 'creaone-computer-use', serverName: 'CreaOne 电脑操作', toolName: 'desktop_observe' },
  );
  assert.deepEqual(
    resolveToolMcpMeta({
      toolName: 'mcp_tool',
      args: { type: 'mcpToolCall', server: 'creaone-orchestrator', tool: 'browser_open' },
      resolveBridge,
    }),
    { source: 'work_browser', serverId: 'creaone-work-browser', serverName: 'CreaOne 工作浏览器', toolName: 'browser_open' },
  );
  assert.deepEqual(
    resolveToolMcpMeta({ toolName: 'mcp__thirdparty__desktop_observe', resolveBridge }),
    { source: 'external', serverName: 'thirdparty', toolName: 'desktop_observe' },
  );
  assert.deepEqual(
    resolveToolMcpMeta({
      toolName: 'mcp_tool',
      args: { type: 'mcpToolCall', server: 'thirdparty', tool: 'browser_open' },
      resolveBridge,
    }),
    { source: 'external', serverName: 'thirdparty', toolName: 'browser_open' },
  );
});
