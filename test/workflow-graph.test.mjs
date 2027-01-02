import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { stream } from '../scripts/verify-smoke.mjs';
import { startRuntime } from './runtime-test-support.mjs';
import { Store } from '../src/storage/db.ts';
import { LEGACY_ORCHESTRATION_PRESETS } from '../src/shared/orchestration-profile.ts';
import { createBuiltinWorkflowGraph } from '../src/shared/workflow-graph.ts';
import { startFakeModel, writeToolCalls } from './fixtures/fake-model.mjs';

const graphPath = '/orchestration/graphs';
const profilePath = '/orchestration/profile';
const terminal = run => ['completed', 'halted', 'failed', 'cancelled'].includes(run.status);
const blockingReview = JSON.stringify({ passed: false, summary: '发现阻断问题', issues: [
  { id: 'issue', severity: 'major', owner: 'backend', summary: '需要修复' },
] });

async function fixture(t, model) {
  const home = mkdtempSync(join(tmpdir(), 'creaone-graph-'));
  const data = join(home, 'data');
  let runtime;
  t.after(async () => { await runtime?.close(); await model?.close(); rmSync(home, { recursive: true, force: true }); });
  const start = async () => { runtime = await startRuntime({ host: createKeychain(), home: data, externalHarnesses: [] }); };
  await start();
  const request = (path, method = 'GET', body, signal, authenticated = true) => fetch(runtime.config.baseUrl + path, {
    method, signal, headers: { ...(authenticated && { Authorization: 'Bearer ' + runtime.config.token }), 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const api = async (...args) => (await request(...args)).json();
  const ok = async (...args) => {
    const result = await api(...args);
    assert.equal(result.code, 0, result.message);
    return result.data;
  };
  return { home, data, request, api, ok, restart: async () => { await runtime.close(); await start(); } };
}

async function setupRun(t, model) {
  const f = await fixture(t, model);
  const root = join(f.home, 'repo');
  mkdirSync(root);
  execFileSync('git', ['-C', root, 'init', '-q']);
  await f.ok('/models', 'POST', {
    name: '离线模型', apiType: 'openai-compatible', baseUrl: model.baseUrl, apiKey: 'smoke-secret', models: ['primary'], isDefault: true,
  });
  const { id: workspaceId } = await f.ok('/workspaces', 'POST', { name: '代码', kind: 'coding', rootPath: root });
  const { id } = await f.ok('/sessions', 'POST', { workspaceId, permissionMode: 'workspace' });
  const sessions = '/sessions/' + id;
  const subscribe = async () => stream(await f.request(sessions + '/stream', 'GET', undefined, AbortSignal.timeout(25_000)));
  return { ...f, sessions, subscribe };
}

test('图管理接口校验拓扑并持久化激活图与双向同步结果', async t => {
  const { api, data, ok, restart } = await fixture(t);
  assert.equal((await api(graphPath, 'GET', undefined, undefined, false)).code, 40100);
  const initial = await ok(graphPath);
  assert.equal(initial.activeGraphId, 'unified-implementation');
  assert.deepEqual(initial.graphs.map(graph => graph.id), [
    'unified-implementation', 'all-star',
  ]);
  const unified = initial.graphs[0];
  assert.deepEqual(unified.nodes.map(node => node.id), ['n-plan', 'n-gate', 'n-unified', 'n-merge', 'n-review', 'n-done']);
  assert.deepEqual(unified.nodes.filter(node => node.permission === 'worktree_write').map(node => node.id), ['n-unified']);
  assert.equal(unified.execution?.implementationMode, 'unified');
  for (const graph of initial.graphs.slice(1)) {
    assert.equal(graph.builtin, true);
    assert.deepEqual(graph.nodes.map(node => node.id), ['n-plan', 'n-gate', 'n-fe', 'n-be', 'n-merge', 'n-review', 'n-done']);
    assert.deepEqual(graph.edges.map(edge => edge.id), ['e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8', 'e9', 'e10']);
    assert.deepEqual(graph.edges.slice(8), [
      { id: 'e9', from: 'n-gate', to: 'n-plan', kind: 'loop', label: '门禁驳回回跳' },
      { id: 'e10', from: 'n-review', to: 'n-be', kind: 'loop', label: '审测失败回跳（后端）' },
    ]);
  }
  assert.equal((await api(graphPath, 'POST', { name: '不存在', sourceGraphId: 'missing' })).code, 40401);
  assert.equal((await api(graphPath + '/missing/reset', 'POST')).code, 40401);
  assert.equal((await api(graphPath + '/all-star', 'PATCH', { name: '改名' })).code, 40001);
  assert.equal((await api(graphPath + '/all-star', 'DELETE')).code, 40301);
  assert.equal((await api(graphPath + '/all-star/activate', 'POST', { extra: true })).code, 40001);
  const { nodes, edges } = initial.graphs.find(graph => graph.id === 'all-star');
  for (const draft of [
    { nodes: [] }, { nodes: Array.from({ length: 33 }, (_, i) => ({ ...nodes[0], id: 'r' + i })), edges: [] },
    { nodes: [nodes[1]], edges: [] }, { nodes: [...nodes, nodes[0]] },
    { edges: [...edges, edges[0]] }, { edges: [{ ...edges[0], to: 'missing' }] },
    { edges: [{ ...edges[0], to: edges[0].from }] }, { nodes: [{ ...nodes[0], onFail: 'loop-to:missing' }], edges: [] },
    { nodes: [{ ...nodes[0], permission: 'admin' }], edges: [] },
  ]) assert.equal((await api(graphPath, 'POST', { name: '无效', ...draft })).code, 40001);

  const direct = await ok(graphPath, 'POST', { name: '单节点', nodes: [nodes[0]], edges: [] });
  assert.equal(direct.nodes.length, 1);
  const clone = await ok(graphPath, 'POST', { name: 'Team Topology', sourceGraphId: 'creaone-native-only' });
  assert.match(clone.id, /^custom-team-topology-[a-z0-9]+$/u);
  assert.equal(clone.nodes[0].harnessId, 'creaone-native');
  assert.equal((await ok(profilePath)).roles.planner.harnessId, 'antigravity');
  const item = graphPath + '/' + clone.id;
  const customNodes = clone.nodes.map(node => {
    if (node.role === 'planner') return { ...node, id: 'custom-plan', x: 77, modelId: 'studio-model', prompt: '来自画布' };
    if (node.role === 'gate') return { ...node, requireApproval: false, onFail: 'loop-to:custom-plan' };
    if (node.role === 'reviewer') return { ...node, maxRounds: 2, onFail: 'block' };
    return node;
  });
  const customEdges = clone.edges.map(edge => ({ ...edge,
    from: edge.from === 'n-plan' ? 'custom-plan' : edge.from,
    to: edge.to === 'n-plan' ? 'custom-plan' : edge.to,
  }));
  await ok(item, 'PATCH', { nodes: customNodes, edges: customEdges });
  const active = await ok(item + '/activate', 'POST');
  assert.equal(active.activeGraphId, clone.id);
  assert.equal(active.profile.roles.planner.modelId, 'studio-model');
  assert.equal(active.profile.roles.planner.extraPrompt, '来自画布');
  assert.equal(active.profile.requirePlanApproval, false);
  assert.equal(active.profile.maxReviewRounds, undefined);

  const store = new Store(data);
  try {
    assert.throws(() => store.transaction(() => {
      store.patchOrchestrationProfile({ roles: { planner: { extraPrompt: '应回滚' } } });
      throw new Error('事务回滚');
    }), /事务回滚/u);
    assert.equal(store.orchestrationProfile().roles.planner.extraPrompt, '来自画布');
    assert.equal(store.workflowGraphs().graphs.find(graph => graph.id === clone.id).nodes[0].prompt, '来自画布');
  } finally { store.close(); }

  await ok(profilePath, 'PATCH', { presetId: 'creaone-native-only', roles: { planner: { extraPrompt: '来自旧表单' } }, maxReviewRounds: 4 });
  await restart();
  const saved = await ok(graphPath);
  const graph = saved.graphs.find(graph => graph.id === clone.id);
  assert.equal(saved.activeGraphId, clone.id);
  assert.equal(graph.nodes[0].x, 77);
  assert.equal(graph.nodes[0].prompt, '来自旧表单');
  assert.equal(graph.nodes.find(node => node.role === 'reviewer').maxRounds, 2,
    '旧配置字段不得改写图中保留的历史上限事实');
  assert.deepEqual(graph.edges, customEdges);
  assert.equal((await api(item + '/reset', 'POST')).code, 40001);
  assert.deepEqual(await ok(item, 'DELETE'), { deleted: true, id: clone.id, activeGraphId: 'unified-implementation' });
  assert.equal((await ok(profilePath)).roles.planner.harnessId, 'antigravity');
  const builtin = graphPath + '/all-star';
  await ok(builtin + '/activate', 'POST');
  await ok(builtin, 'PATCH', { nodes: nodes.map(node => node.role === 'gate' ? { ...node, requireApproval: false } : node) });
  assert.equal((await ok(profilePath)).requirePlanApproval, false);
  const reset = await ok(builtin + '/reset', 'POST');
  assert.deepEqual(reset.nodes, nodes);
  assert.deepEqual(reset.edges, edges);
  assert.equal((await ok(profilePath)).requirePlanApproval, true);
});

test('运行态通过 SSE 推送三泳道和 Diff，审测阻断策略随运行快照固定', { timeout: 30000 }, async t => {
  const secret = 'TRACE_PRIVATE_TOOL_ARGUMENT';
  const model = await startFakeModel({ respond({ task, toolCount, write }) {
    if (task.startsWith('[planning/')) write({ content: '# 规格书\n规划正文' }, 'stop');
    else if (task.startsWith('[reviewing/')) write({ content: blockingReview }, 'stop');
    else if (!toolCount) writeToolCalls(write, ['write_file', { path: 'backend.txt', content: secret }]);
    else write({ content: 'a'.repeat(16_100) + '实现完成' }, 'stop');
    return true;
  } });
  const { ok, sessions, subscribe, restart } = await setupRun(t, model);
  await ok(profilePath, 'PATCH', { presetId: 'creaone-native-only' });
  const native = (await ok(graphPath)).graphs.find(graph => graph.id === 'creaone-native-only');
  assert.equal(native.builtin, false);
  const custom = await ok(graphPath, 'POST', {
    name: '阻断', sourceGraphId: native.id, activate: true,
    nodes: native.nodes.map(node => node.role === 'reviewer' ? { ...node, onFail: 'block' } : node),
  });
  const events = await subscribe();
  const start = await ok(sessions + '/workflows', 'POST', { prompt: '验证轨迹', mode: 'backend_only' });
  assert.deepEqual(start.graphSnapshot, custom);
  const seen = [];
  const liveStages = [];
  let done;
  let approvals = 0;
  for await (const event of events) {
    if (event.type === 'workflow_delta') {
      liveStages.push(...event.data.stages);
      continue;
    }
    if (event.type !== 'workflow_updated') continue;
    const { run } = event.data;
    seen.push(run);
    if (run.status === 'awaiting_approval') {
      const firstApproval = approvals++ === 0;
      if (firstApproval) await ok(graphPath + '/' + custom.id, 'PATCH', { nodes: native.nodes });
      const approved = await ok('/workflows/' + run.id + '/approve', 'POST', { decision: firstApproval ? 'revise' : 'approve' });
      if (firstApproval) assert.deepEqual(approved.activeEdgeIds, ['e9']);
    }
    if (terminal(run)) { done = run; break; }
  }
  assert.equal(done?.status, 'halted');
  assert.equal(done.haltReason, 'route_blocked');
  assert.equal(done.loopTriggered, false);
  assert.deepEqual(done.activeEdgeIds, []);
  assert.equal(done.round, 1);
  assert.deepEqual(done.stages.map(stage => stage.nodeId), ['n-plan', 'n-plan', 'n-be', 'n-review']);
  assert.ok(seen.every(run => run.loopTriggered === false));
  const backend = done.stages.find(stage => stage.role === 'backend');
  assert.equal(backend.output.length, 16_000);
  assert.match(backend.output, /实现完成$/u);
  assert.deepEqual(new Set(backend.traces.map(entry => entry.lane)), new Set(['input', 'model', 'tool']));
  assert.ok(backend.traces.every(entry => entry.finishedAt && entry.status === 'ok' && entry.durationMs >= 0));
  assert.doesNotMatch(JSON.stringify(backend.traces), new RegExp(secret, 'u'));
  assert.ok(liveStages.some(stage => stage.traces?.some(entry => entry.lane === 'tool' && entry.status === 'running')));
  assert.ok(liveStages.some(stage => stage.status === 'running' && stage.output &&
    Date.parse(stage.lastActivityAt) >= Date.parse(stage.startedAt)));
  for (const edge of ['e1', 'e3', 'e5', 'e6', 'e9']) assert.ok(seen.some(run => run.activeEdgeIds?.includes(edge)), edge);
  assert.equal(backend.files[0]?.filePath, 'backend.txt');
  assert.equal(backend.files[0]?.additions, 1);
  assert.equal(backend.files[0]?.deletions, 0);
  assert.match(backend.files[0]?.diffText, /\+TRACE_PRIVATE_TOOL_ARGUMENT/u);
  assert.equal(done.checkpointIds.length, 1);
  await restart();
  assert.deepEqual((await ok(sessions + '/workflows'))[0], done);
});

for (const [owners, expectedEdgeIds] of [
  [['frontend'], ['e8']],
  [['backend'], ['e10']],
  [['frontend', 'backend'], ['e8', 'e10']],
]) test('审测按实际责任方 ' + owners.join('/') + ' 发布回跳边，并记录未隔离的 Git 工作区 Diff', { timeout: 30000 }, async t => {
  const model = await startFakeModel({ respond({ task, toolCount, write }) {
    if (task.startsWith('[reviewing/reviewer/1]')) write({ content: JSON.stringify({
      passed: false, summary: '发现阻断问题', issues: owners.map(owner => ({
        id: owner, severity: 'major', owner, summary: '需要修复',
      })),
    }) }, 'stop');
    else if (task.startsWith('[reviewing/')) write({ content: JSON.stringify({ passed: true, summary: '通过', issues: [] }) }, 'stop');
    else if (!toolCount) writeToolCalls(write, ['write_file', { path: 'serial.txt', content: '修复内容' }]);
    else write({ content: '修复完成' }, 'stop');
    return true;
  } });
  const { ok, sessions, subscribe } = await setupRun(t, model);
  await ok(profilePath, 'PATCH', { presetId: 'creaone-native-only', useWorktreeForParallel: false });
  const events = await subscribe();
  await ok(sessions + '/workflows', 'POST', { prompt: '验证回跳', mode: 'review_only' });
  let loop;
  let done;
  for await (const event of events) {
    if (event.type !== 'workflow_updated') continue;
    const { run } = event.data;
    if (run.status === 'fixing' && run.loopTriggered) loop = run;
    if (terminal(run)) { done = run; break; }
  }
  assert.equal(done?.status, 'completed', done?.errorMessage ?? '缺少终态事件');
  assert.deepEqual(done.activeEdgeIds, ['e7']);
  assert.equal(done.loopTriggered, false);
  const fixes = done.stages.filter(stage => stage.phase === 'fixing');
  assert.deepEqual(fixes.map(stage => stage.role), owners);
  const targets = fixes.map(stage => stage.nodeId);
  const actualLoopEdgeIds = done.graphSnapshot.edges
    .filter(edge => edge.kind === 'loop' && edge.from === 'n-review' && targets.includes(edge.to))
    .map(edge => edge.id);
  assert.deepEqual(actualLoopEdgeIds, expectedEdgeIds);
  assert.deepEqual(loop?.activeEdgeIds, actualLoopEdgeIds);
  const [fix] = fixes;
  assert.equal(fix.files[0]?.filePath, 'serial.txt');
  assert.match(fix.files[0]?.diffText, /\+修复内容/u);
  assert.deepEqual(done.checkpointIds, []);
});

test('旧版内置编排只保留激活或编辑过的配置为副本，删除后不再次生成', t => {
  const data = mkdtempSync(join(tmpdir(), 'creaone-graph-presets-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const original = new Store(data);
  const custom = original.createWorkflowGraph({ name: '已有副本' });
  original.close();
  const legacy = new DatabaseSync(join(data, 'creaone.sqlite'));
  const [untouched, edited, active] = LEGACY_ORCHESTRATION_PRESETS.map(preset => createBuiltinWorkflowGraph(preset));
  edited.nodes[0].prompt = '自定义规划';
  legacy.prepare("UPDATE app_settings SET value_json=? WHERE key='orchestration_graphs'").run(JSON.stringify({
    activeGraphId: active.id, graphs: [untouched, edited, active, custom],
  }));
  legacy.close();
  const upgraded = new Store(data);
  try {
    const state = upgraded.workflowGraphs();
    assert.equal(state.activeGraphId, active.id);
    assert.deepEqual(state.graphs.filter(graph => !graph.builtin).map(graph => graph.id), [edited.id, active.id, custom.id]);
    assert.equal(state.graphs.find(graph => graph.id === edited.id).nodes[0].prompt, '自定义规划');
    upgraded.deleteWorkflowGraph(active.id);
    assert.equal(upgraded.workflowGraphs().activeGraphId, 'unified-implementation');
    assert.equal(upgraded.workflowGraphs().graphs.some(graph => graph.id === active.id), false);
  } finally {
    upgraded.close();
  }
});

test('旧版 SQLite 运行记录升级后可读，旧表单设置用于生成默认激活图', t => {
  const data = mkdtempSync(join(tmpdir(), 'creaone-graph-migrate-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const original = new Store(data);
  const profileSnapshot = original.orchestrationProfile();
  const session = original.createSession({ workspaceId: 'personal' });
  const run = original.createWorkflowRun({
    sessionId: session.id, workspaceId: session.workspaceId, turnId: 'legacy-turn', mode: 'full', prompt: '旧记录',
    status: 'completed', currentPhase: 'completed', maxRounds: 3, profileSnapshot,
  });
  original.close();
  const legacy = new DatabaseSync(join(data, 'creaone.sqlite'));
  legacy.exec('ALTER TABLE workflow_runs DROP COLUMN graph_snapshot_json; ALTER TABLE workflow_runs DROP COLUMN runtime_visual_json; ' +
    'ALTER TABLE workflow_runs DROP COLUMN recovery_records_json');
  profileSnapshot.presetId = 'claude-codex';
  profileSnapshot.roles.reviewer.extraPrompt = '旧配置';
  legacy.prepare("INSERT INTO app_settings VALUES ('orchestration_profile', ?)").run(JSON.stringify(profileSnapshot));
  legacy.close();

  const upgraded = new Store(data);
  try {
    assert.deepEqual(upgraded.workflowRun(run.id), run);
    const state = upgraded.workflowGraphs();
    assert.equal(state.activeGraphId, 'claude-codex');
    assert.deepEqual(state.graphs.filter(item => item.builtin).map(item => item.id), ['unified-implementation', 'all-star']);
    const graph = state.graphs.find(item => item.id === state.activeGraphId);
    assert.equal(graph.nodes.find(node => node.role === 'reviewer').prompt, '旧配置');
    const interrupted = upgraded.createWorkflowRun({ ...run, status: 'fixing', currentPhase: 'fixing',
      graphSnapshot: graph, activeEdgeIds: ['e8'], loopTriggered: true });
    upgraded.updateWorkflowRun(interrupted.id, { stages: [{ id: 'stage', role: 'backend', phase: 'fixing', round: 1,
      harnessId: 'creaone-native', modelId: '', status: 'running', summary: '', traces: [{
        id: 'trace', lane: 'tool', title: 'write_file', status: 'running', startedAt: new Date().toISOString(), durationMs: 0,
      }] }] });
    upgraded.recoverInterruptedWorkflowRuns();
    const recovered = upgraded.workflowRun(interrupted.id);
    assert.equal(recovered.status, 'cancelled');
    assert.deepEqual(recovered.activeEdgeIds, []);
    assert.equal(recovered.loopTriggered, false);
    assert.equal(recovered.stages[0].traces[0].status, 'error');
    assert.ok(recovered.stages[0].traces[0].finishedAt);
  } finally { upgraded.close(); }
});

test('旧库内置图补齐回跳边且保留用户配置，自建图原样返回', t => {
  const data = mkdtempSync(join(tmpdir(), 'creaone-graph-legacy-loops-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const original = new Store(data);
  const builtin = structuredClone(original.workflowGraphs().graphs.find(graph => graph.id === 'all-star'));
  original.close();
  builtin.updatedAt = '2026-01-01T00:00:00.000Z';
  builtin.nodes = builtin.nodes.map(node => ({ ...node, x: node.x + 37, y: node.y + 19,
    prompt: '保留用户提示词', harnessId: 'creaone-native', modelId: 'user-model',
    ...(node.role === 'reviewer' && { maxRounds: 5 }),
    ...(node.role === 'gate' && { requireApproval: false }),
  }));
  const expectedLoops = builtin.edges.slice(8);
  builtin.edges = builtin.edges.slice(0, 8);
  const custom = { ...structuredClone(builtin), id: 'custom-legacy', builtin: false, name: '用户自建图' };
  const saved = { activeGraphId: builtin.id, graphs: [builtin, custom] };
  const legacy = new DatabaseSync(join(data, 'creaone.sqlite'));
  legacy.prepare("INSERT INTO app_settings VALUES ('orchestration_graphs', ?)").run(JSON.stringify(saved));
  legacy.close();

  const upgraded = new Store(data);
  try {
    const state = upgraded.workflowGraphs();
    const healed = state.graphs.find(graph => graph.id === builtin.id);
    assert.equal(state.activeGraphId, builtin.id);
    assert.deepEqual(healed.edges.slice(0, 8), builtin.edges);
    assert.deepEqual(healed.edges.slice(8), expectedLoops);
    assert.deepEqual(healed, { ...builtin, edges: [...builtin.edges, ...expectedLoops] });
    assert.deepEqual(healed.edges
      .filter(edge => edge.kind === 'loop' && edge.from === 'n-gate' && edge.to === 'n-plan')
      .map(edge => edge.id), ['e9']);
    assert.deepEqual(healed.edges
      .filter(edge => edge.kind === 'loop' && edge.from === 'n-review' && edge.to === 'n-be')
      .map(edge => edge.id), ['e10']);
    assert.deepEqual(state.graphs.find(graph => graph.id === custom.id), custom);
    assert.deepEqual(upgraded.workflowGraphs(), state);
    assert.deepEqual(JSON.parse(upgraded.db.prepare(
      "SELECT value_json FROM app_settings WHERE key='orchestration_graphs'",
    ).get().value_json), saved);
  } finally { upgraded.close(); }
});

test('内置图自愈不恢复普通边、不覆盖已有回跳边，也不恢复被修改的失败策略', t => {
  const data = mkdtempSync(join(tmpdir(), 'creaone-graph-preserve-edits-'));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const original = new Store(data);
  const graphs = structuredClone(original.workflowGraphs().graphs);
  original.close();
  const edited = graphs.find(graph => graph.id === 'all-star');
  edited.edges = edited.edges.filter(edge => !['e2', 'e9'].includes(edge.id))
    .map(edge => edge.id === 'e10' ? { ...edge, label: '用户回跳标签', to: 'n-plan' } : edge);
  for (const graph of graphs.filter(graph => graph.id !== 'all-star')) {
    graph.nodes = graph.nodes.map(node => ({ ...node,
      ...(node.role === 'gate' && { onFail: graph.id === 'claude-codex' ? 'block' : 'loop-to:n-be' }),
      ...(node.role === 'reviewer' && { onFail: graph.id === 'claude-codex' ? 'block' : 'loop-to:n-plan' }),
    }));
    graph.edges = graph.edges.filter(edge => edge.kind !== 'loop');
  }
  const expected = structuredClone(graphs);
  expected.find(graph => graph.id === 'all-star').edges.push({
    id: 'e9', from: 'n-gate', to: 'n-plan', kind: 'loop', label: '门禁驳回回跳',
  });
  const legacy = new DatabaseSync(join(data, 'creaone.sqlite'));
  legacy.prepare("INSERT INTO app_settings VALUES ('orchestration_graphs', ?)").run(JSON.stringify({
    activeGraphId: edited.id, graphs,
  }));
  legacy.close();

  const upgraded = new Store(data);
  try {
    assert.deepEqual(upgraded.workflowGraphs().graphs, expected);
  } finally { upgraded.close(); }
});
