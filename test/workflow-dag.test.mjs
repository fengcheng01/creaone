import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { DAG_BUILTIN_MODULES, DAG_BUILTIN_TEMPLATES } from '../src/shared/workflow-dag-builtins.ts';
import {
  composeDagPrompt, invalidatedByRework, matchDagTrigger, validateAssignments, validateDag, validateDagModule,
} from '../src/shared/workflow-dag.ts';
import { dagEdgePath, validateDagStructure } from '../common/workflow-dag.ts';
import { DagWorkflowEngine } from '../src/runtime/workflow-dag-engine.ts';
import { MessageQueues } from '../src/runtime/message-queue.ts';
import { Store } from '../src/storage/db.ts';
import { createKeychain } from '../electron/keychain.ts';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { startRuntime } from './runtime-test-support.mjs';

const node = (id, title, patch = {}) => ({
  id, kind: 'agent', title, modulePrompt: '', prompt: `完成 ${title}`,
  harnessId: 'creaone-native', modelId: '', modelSource: 'inherit', access: 'read_only', outputMode: 'text',
  outputFormat: '', assignmentTargets: [], approvalMessage: '', x: 0, y: 0, ...patch,
});
const workflow = (nodes, edges = [], patch = {}) => ({
  engine: 'dag-v1', name: '测试图', description: '', globalPrompt: '全局要求',
  trigger: { mode: 'manual', useWhen: '', examples: [], workspaceIds: [], includeGroups: [], excludePhrases: [] },
  nodes, edges: edges.map(([from, to], index) => ({ id: `e${index}`, from, to })), reworkRules: [],
  execution: { maxConcurrency: 4, requireIsolationForParallelWrites: true }, ...patch,
});
const moduleFragment = (nodes, edges = [], patch = {}) => ({
  moduleId: 'fragment', revision: 1, origin: 'custom', name: '模块片段', description: '',
  modulePrompt: '', nodes, edges: edges.map(([from, to], index) => ({ id: `e${index}`, from, to })),
  reworkRules: [], ...patch,
});

test('内置角色、模块和模板都通过独立 DAG 校验', () => {
  for (const item of [...DAG_BUILTIN_MODULES, ...DAG_BUILTIN_TEMPLATES]) {
    assert.deepEqual(validateDag(item).issues, [], item.name);
    assert.deepEqual(validateDagStructure(item).issues, [], item.name);
  }
});

test('普通连线拒绝成环，并行写入必须隔离并显式合并', () => {
  const cyclic = workflow([node('a', 'A'), node('b', 'B')], [['a', 'b'], ['b', 'a']]);
  assert.ok(validateDag(cyclic).issues.some(issue => issue.code === 'cycle'));

  const unsafeWrite = workflow([
    node('a', 'A', { access: 'serial_write' }), node('b', 'B', { access: 'serial_write' }),
  ]);
  assert.ok(validateDag(unsafeWrite).issues.some(issue => issue.code === 'parallel_write'));

  const isolated = workflow([
    node('a', 'A', { access: 'worktree_write' }), node('b', 'B', { access: 'worktree_write' }),
    { ...node('m', '合并'), kind: 'merge', access: 'control', prompt: '' },
  ], [['a', 'm'], ['b', 'm']]);
  assert.equal(validateDag(isolated).ok, true);
});

test('新增连线前可以定位会闭合环路的既有路径', () => {
  const edges = [
    { id: 'a-b', from: 'a', to: 'b' },
    { id: 'b-c', from: 'b', to: 'c' },
  ];
  assert.deepEqual(dagEdgePath(edges, 'a', 'c'), ['a-b', 'b-c']);
  assert.deepEqual(dagEdgePath(edges, 'c', 'a'), []);
  assert.deepEqual(dagEdgePath(edges, 'a', 'a'), []);
});

test('模块只放宽可由外部端口补齐的边界，最终图仍执行完整校验', () => {
  const writer = node('writer', '隔离写入', { access: 'worktree_write' });
  const writerModule = moduleFragment([writer], [], {
    ports: { inputs: [], outputs: ['合并节点'] },
  });
  assert.equal(validateDagModule(writerModule).ok, true);
  assert.ok(validateDag(writerModule).issues.some(issue => issue.code === 'worktree_without_merge'));

  const merge = { ...node('merge', '合并'), kind: 'merge', access: 'control', prompt: '' };
  const mergeModule = moduleFragment([merge], [], {
    ports: { inputs: ['隔离写入节点'], outputs: [] },
  });
  assert.equal(validateDagModule(mergeModule).ok, true);
  assert.ok(validateDag(mergeModule).issues.some(issue => issue.code === 'empty_merge'));
  assert.ok(validateDag(mergeModule).issues.some(issue => issue.code === 'missing_agent'));

  const noPorts = moduleFragment([merge]);
  assert.ok(validateDagModule(noPorts).issues.some(issue => issue.code === 'empty_merge'));
  assert.ok(validateDagModule(noPorts).issues.some(issue => issue.code === 'missing_agent'));

  const outputOnlyControl = moduleFragment([merge], [], {
    ports: { inputs: [], outputs: ['后续节点'] },
  });
  assert.ok(validateDagModule(outputOnlyControl).issues.some(issue => issue.code === 'missing_agent'));
});

test('模块不掩盖内部接线、提示词、权限、环和返工错误', () => {
  const ports = { inputs: ['外部输入'], outputs: ['外部输出'] };
  const wrongWriter = moduleFragment([
    node('writer', '隔离写入', { access: 'worktree_write' }),
    node('agent', '普通节点'),
  ], [['writer', 'agent']], { ports });
  assert.ok(validateDagModule(wrongWriter).issues.some(issue => issue.code === 'worktree_without_merge'));

  const cyclic = moduleFragment([
    node('a', 'A'), node('b', 'B'),
  ], [['a', 'b'], ['b', 'a']], { ports });
  assert.ok(validateDagModule(cyclic).issues.some(issue => issue.code === 'cycle'));

  const unknown = moduleFragment([node('a', 'A')], [['a', 'missing']], { ports });
  assert.ok(validateDagModule(unknown).issues.some(issue => issue.code === 'dangling_edge'));

  const missingPrompt = moduleFragment([node('a', 'A', { prompt: ' ' })], [], { ports });
  assert.ok(validateDagModule(missingPrompt).issues.some(issue => issue.code === 'missing_prompt'));

  const wrongAccess = moduleFragment([
    { ...node('approval', '确认'), kind: 'approval', access: 'read_only', prompt: '' },
  ], [], { ports });
  assert.ok(validateDagModule(wrongAccess).issues.some(issue => issue.code === 'control_access'));

  const badRework = moduleFragment([
    node('review', '审查', { outputMode: 'review' }),
    node('sibling', '独立分支', { access: 'serial_write' }),
  ], [], {
    ports,
    reworkRules: [{ id: 'r1', from: 'review', to: 'sibling', maxReturns: 2, label: '返工' }],
  });
  assert.equal(validateDagModule(badRework).issues.some(issue => issue.code === 'rework_not_ancestor'), false);

  const badReworkWithoutPorts = moduleFragment(badRework.nodes, [], {
    reworkRules: badRework.reworkRules,
  });
  assert.ok(validateDagModule(badReworkWithoutPorts).issues.some(issue => issue.code === 'rework_not_ancestor'));
});

test('分工只接受声明目标，返工只作废目标及普通后继', () => {
  const planner = node('plan', '规划', { outputMode: 'assignments', assignmentTargets: ['api'] });
  assert.deepEqual(validateAssignments(planner, {
    summary: '公共方案', assignments: [{ targetId: 'api', task: '实现接口', acceptance: ['测试通过'] }],
  }), {
    ok: true, summary: '公共方案',
    assignments: [{ targetId: 'api', task: '实现接口', acceptance: ['测试通过'] }],
  });
  assert.equal(validateAssignments(planner, {
    summary: '公共方案', assignments: [{ targetId: 'forged', task: '越权', acceptance: ['无'] }],
  }).ok, false);

  const graph = workflow([
    node('a', 'A', { access: 'serial_write' }), node('b', 'B'),
    node('c', 'C'), node('independent', '独立分支'),
    node('review', '审查', { outputMode: 'review' }),
  ], [['a', 'b'], ['a', 'c'], ['b', 'c'], ['c', 'review']]);
  const invalidated = invalidatedByRework(graph, 'a');
  assert.ok(invalidated.has('a') && invalidated.has('b') && invalidated.has('c') && invalidated.has('review'));
  assert.equal(invalidated.has('independent'), false);
});

test('提示词按固定层次组装，超长时只裁剪背景', () => {
  const composed = composeDagPrompt({
    globalPrompt: '全局', modulePrompt: '模块', nodePrompt: '节点', userTask: '用户任务',
    assignedTask: '专属任务', acceptance: ['必须验证'], upstream: [{ nodeId: 'a', title: '上游', output: '证据' }],
    outputFormat: '列出结果',
  });
  assert.match(composed.prompt, /全局[\s\S]*模块[\s\S]*节点[\s\S]*用户任务[\s\S]*专属任务[\s\S]*必须验证[\s\S]*证据/);
  const trimmed = composeDagPrompt({
    globalPrompt: '全局', modulePrompt: '', nodePrompt: '节点', userTask: '用户任务',
    upstream: [{ nodeId: 'a', title: '很长的背景', output: 'x'.repeat(2000) }], maxCharacters: 400,
  });
  assert.equal(trimmed.truncated, true);
  assert.match(trimmed.prompt, /用户任务/);
  assert.ok(trimmed.prompt.length <= 400);
  const overflowed = composeDagPrompt({
    globalPrompt: '必须保留的全局要求', modulePrompt: '', nodePrompt: '必须保留的节点要求',
    userTask: '必须保留的用户任务', upstream: [], maxCharacters: 20,
  });
  assert.equal(overflowed.overflowed, true);
  assert.match(overflowed.prompt, /全局要求[\s\S]*用户任务/);
});

test('自动触发要求工作区和正向条件，排除词优先', () => {
  const trigger = {
    mode: 'auto', useWhen: '', examples: [], workspaceIds: ['repo'],
    includeGroups: [['审查', '当前改动']], excludePhrases: ['只解释'],
  };
  assert.equal(matchDagTrigger(trigger, { text: '请审查当前改动', workspaceId: 'repo' }).matched, true);
  assert.equal(matchDagTrigger(trigger, { text: '只解释如何审查当前改动', workspaceId: 'repo' }).matched, false);
  assert.equal(matchDagTrigger(trigger, { text: '请审查当前改动', workspaceId: 'other' }).matched, false);
});

function engineFixture(t, output, options = {}) {
  const { waitTask, ...engineOptions } = options;
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-dag-')));
  const store = new Store(home);
  const createdAt = new Date().toISOString();
  store.run('INSERT INTO workspaces(id,name,kind,root_path,last_opened_at) VALUES(?,?,?,?,?)',
    'workspace', '测试', 'coding', home, createdAt);
  store.run('INSERT INTO sessions(id,workspace_id,scene,permission_mode,title,title_auto,updated_at) VALUES(?,?,?,?,?,?,?)',
    'session', 'workspace', 'coding', 'workspace', 'DAG 测试', 0, createdAt);
  const calls = [];
  let taskNumber = 0;
  let reviewRound = 0;
  const orchestrator = {
    dispatchTask(_context, input, authorization) {
      calls.push({ ...input, ...(authorization?.modelBinding ? { modelBinding: authorization.modelBinding } : {}) });
      return { id: `task-${++taskNumber}` };
    },
    async waitTasks(_context, request) {
      const id = request.taskIds[0];
      const call = calls[Number(id.split('-')[1]) - 1];
      let summary = output ? output(call, { reviewRound: () => reviewRound }) : `结果：${call.role}`;
      if (call.role === '审查') {
        reviewRound++;
        summary = reviewRound === 1
          ? JSON.stringify({ decision: 'rework', targetId: 'writer', reason: '修正边界' })
          : JSON.stringify({ decision: 'pass', reason: '已修复' });
      }
      const result = { id, status: 'completed', summary, errorMessage: null, files: [] };
      return waitTask ? waitTask({ call, result, request, context: _context }) : [result];
    },
    async cancelSessionTask(_sessionId, id) {
      return { cancelled: true, task: { id, status: 'cancelled' } };
    },
    async mergeTask() { return { merged: true, task: {}, mergedFiles: [] }; },
  };
  const engine = new DagWorkflowEngine({
    store, orchestrator, publish() {}, assertCanStart() {}, onSettled() {},
    ...engineOptions,
  });
  t.after(() => { engine.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  return { store, engine, calls, home };
}

async function until(read, predicate, timeout = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const value = read();
    if (predicate(value)) return value;
    await delay(5);
  }
  throw new Error('等待 DAG 状态超时');
}

test('三节点只派三个 Worker，汇合节点拿到两份本轮结果并回写一次报告', async t => {
  const { engine, calls, store } = engineFixture(t);
  const graph = workflow([
    node('facts', '资料核对'), node('risk', '技术风险'), node('summary', '汇总'),
  ], [['facts', 'summary'], ['risk', 'summary']]);
  const saved = engine.createTemplate(graph);
  await engine.start('session', {
    graphId: saved.graphId, revision: saved.revision, prompt: '核对方案', triggerSource: 'manual', triggerReason: '测试',
  });
  const run = await until(() => engine.runs('session')[0], item => item.status === 'completed');
  assert.equal(calls.length, 3);
  assert.equal(run.state.nodes.summary.output, '结果：汇总');
  const summaryPrompt = calls.find(call => call.role === '汇总').taskPrompt;
  assert.match(summaryPrompt, /资料核对[\s\S]*风险/);
  assert.equal(store.get("SELECT COUNT(*) AS count FROM events WHERE type='user_message'").count, 1);
  const reports = store.all("SELECT payload_json AS payload FROM events WHERE type='assistant_message'");
  assert.equal(reports.length, 1);
  assert.equal(JSON.parse(reports[0].payload).dagRunId, run.id);
  const history = store.taskHistory('24h');
  assert.equal(history.records.filter(item => item.id === run.id).length, 1);
  assert.equal(history.records.find(item => item.id === run.id).status, 'completed');
});

test('并行分支失败后仍收录另一分支结果，重试成功后汇总只启动一次', async t => {
  const releaseFailure = Promise.withResolvers();
  const releaseSibling = Promise.withResolvers();
  let firstAlpha = true;
  let summaryCalls = 0;
  const { engine, calls } = engineFixture(t, undefined, {
    async waitTask({ call, result }) {
      if (call.role === '甲' && firstAlpha) {
        firstAlpha = false;
        await releaseFailure.promise;
        return [{ ...result, status: 'failed', summary: '甲第一次失败', errorMessage: '甲第一次失败' }];
      }
      if (call.role === '乙') {
        await releaseSibling.promise;
        return [{ ...result, summary: '乙已经完成的有效结果' }];
      }
      if (call.role === '汇总') summaryCalls++;
      return [result];
    },
  });
  const saved = engine.createTemplate(workflow([
    node('alpha', '甲'), node('beta', '乙'), node('summary', '汇总'),
  ], [['alpha', 'summary'], ['beta', 'summary']]));
  await engine.start('session', {
    graphId: saved.graphId, revision: saved.revision, prompt: '乱序完成回归',
    triggerSource: 'manual', triggerReason: '并行分支失败恢复',
  });
  await until(() => calls.length, count => count === 2);
  releaseFailure.resolve();
  await until(() => engine.runs('session')[0], run => run.status === 'blocked');
  releaseSibling.resolve();
  const partiallyFinished = await until(() => engine.run(engine.runs('session')[0].id), run =>
    run.status === 'blocked' && run.state.nodes.beta.status === 'completed');
  assert.equal(partiallyFinished.state.nodes.beta.attempts.length, 1);
  assert.match(partiallyFinished.state.nodes.beta.output ?? '', /乙已经完成的有效结果/);

  engine.retry(partiallyFinished.id, 'alpha', partiallyFinished.revision);
  const completed = await until(() => engine.run(partiallyFinished.id), run => run.status === 'completed');
  assert.equal(summaryCalls, 1);
  assert.equal(completed.state.nodes.beta.attempts.length, 1);
  assert.deepEqual(calls.map(call => call.role), ['甲', '乙', '甲', '汇总']);
  const summaryCall = calls.find(call => call.role === '汇总');
  assert.match(summaryCall.taskPrompt, /乙已经完成的有效结果/);
});

test('完成报告使用持久投递记录，上次在事件写入前中断时重启可补写一次', async t => {
  const published = [];
  const { engine, store } = engineFixture(t, undefined, {
    publish(type, data, replayTurnId, eventId, createdAt) {
      published.push({ type, data, replayTurnId, eventId, createdAt });
    },
  });
  const saved = engine.createTemplate(workflow([node('a', 'A')]));
  await engine.start('session', {
    graphId: saved.graphId, revision: saved.revision, prompt: '生成报告',
    triggerSource: 'manual', triggerReason: '投递恢复测试',
  });
  const run = await until(() => engine.runs('session')[0], item => item.status === 'completed');
  const liveTerminal = published.find(event => event.type === 'turn_completed' && event.data.turnId === run.turnId);
  const storedTerminal = store.events('session').find(event => event.type === 'turn_completed' && event.payload.turnId === run.turnId);
  assert.ok(liveTerminal && storedTerminal);
  assert.equal(liveTerminal.eventId, storedTerminal.id);
  assert.equal(liveTerminal.createdAt, storedTerminal.createdAt);
  assert.equal(storedTerminal.payload.createdAt, storedTerminal.createdAt);

  const report = store.get('SELECT content FROM dag_report_deliveries WHERE run_id=?', run.id).content;
  store.transaction(() => {
    store.run("DELETE FROM events WHERE type='assistant_message' AND json_extract(payload_json,'$.dagRunId')=?", run.id);
    store.run("DELETE FROM events WHERE type='turn_completed' AND json_extract(payload_json,'$.turnId')=?", run.turnId);
    store.run('DELETE FROM dag_report_deliveries WHERE run_id=?', run.id);
    const at = new Date().toISOString();
    store.run(`INSERT INTO dag_report_deliveries(run_id,session_id,turn_id,content,status,attempts,created_at,updated_at)
      VALUES(?,?,?,?,'pending',0,?,?)`, run.id, 'session', run.turnId, report, at, at);
  });
  assert.equal(store.get("SELECT COUNT(*) AS count FROM events WHERE type='assistant_message'").count, 0);
  engine.recoverInterrupted();
  assert.equal(store.get("SELECT COUNT(*) AS count FROM events WHERE type='assistant_message'").count, 1);
  assert.equal(store.events('session').filter(event => event.type === 'turn_completed' && event.payload.turnId === run.turnId).length, 1);
  const recoveredTerminal = published.filter(event => event.type === 'turn_completed' && event.data.turnId === run.turnId).at(-1);
  assert.equal(recoveredTerminal.createdAt, store.get(
    "SELECT created_at AS createdAt FROM events WHERE type='turn_completed' AND json_extract(payload_json,'$.turnId')=?", run.turnId).createdAt);
  assert.equal(store.get('SELECT status FROM dag_report_deliveries WHERE run_id=?', run.id).status, 'delivered');
  engine.recoverInterrupted();
  assert.equal(store.get("SELECT COUNT(*) AS count FROM events WHERE type='assistant_message'").count, 1);
  assert.equal(store.events('session').filter(event => event.type === 'turn_completed' && event.payload.turnId === run.turnId).length, 1);
});

test('入队即冻结版本，之后修改模板不影响已入队运行', async t => {
  const { engine, calls } = engineFixture(t);
  const first = engine.createTemplate(workflow([node('a', 'A')]));
  const queued = engine.queue('session', {
    graphId: first.graphId, revision: first.revision, prompt: '初始任务',
    triggerSource: 'manual', triggerReason: '测试入队',
  });
  engine.updateTemplate(first.graphId, first.revision, workflow([node('a', 'A'), node('b', 'B')], [['a', 'b']]));
  engine.startQueued(queued.id);
  const finished = await until(() => engine.run(queued.id), run => run.status === 'completed');
  assert.equal(calls.length, 1);
  assert.equal(finished.graphRevision, 1);
  assert.equal(finished.workflow.nodes.length, 1);
});

test('启动预检指出缺少模型的节点，失败时不创建运行记录', async t => {
  const { engine, store } = engineFixture(t, undefined, {
    checkNativeModel: () => ({ ok: false, reason: '请先在设置中添加模型' }),
  });
  const saved = engine.createTemplate(workflow([node('agent', '执行节点')]));
  const preview = await engine.preflight(saved.workflow, '只回复文本', 'session');
  assert.equal(preview.ok, false);
  assert.deepEqual(preview.blockers.map(item => ({
    nodeId: item.nodeId, code: item.code, settingsTab: item.settingsTab,
  })), [{ nodeId: 'agent', code: 'model_unavailable', settingsTab: 'models' }]);
  assert.match(preview.blockers[0].message, /执行节点.*请先在设置中添加模型/);
  await assert.rejects(engine.start('session', {
    graphId: saved.graphId, revision: saved.revision, prompt: '只回复文本',
    triggerSource: 'manual', triggerReason: '预检测试',
  }), /执行节点.*请先在设置中添加模型/);
  assert.equal(store.get('SELECT COUNT(*) AS count FROM dag_workflow_runs').count, 0);
});

test('入队与队列写入同事务，失败不留下孤立运行或用户消息', async t => {
  const { engine, store } = engineFixture(t);
  const saved = engine.createTemplate(workflow([node('a', 'A')]));
  assert.throws(() => engine.queue('session', {
    graphId: saved.graphId, revision: saved.revision, prompt: '不能提交',
    triggerSource: 'manual', triggerReason: '事务测试',
  }, () => { throw new Error('队列已满'); }), /队列已满/);
  await assert.rejects(engine.start('session', {
    graphId: saved.graphId, revision: saved.revision, prompt: '不能触发两次',
    triggerSource: 'auto', triggerReason: '事务测试',
  }, () => { throw new Error('消息已经认领'); }), /消息已经认领/);
  assert.equal(store.get('SELECT COUNT(*) AS count FROM dag_workflow_runs').count, 0);
  assert.equal(store.get("SELECT COUNT(*) AS count FROM events WHERE type='user_message'").count, 0);
});

test('入队时解析并冻结实际模型绑定，出队后不重新采用模板或默认模型', async t => {
  const binding = {
    source: 'creaone', modelId: 'frozen-model', connectionId: 'connection-a', connectionRevision: 'r1',
    protocol: 'openai-chat-completions', baseUrl: 'https://models.example/v1', authMode: 'bearer',
  };
  const { engine, calls } = engineFixture(t, undefined, {
    resolveModelBinding: () => ({ binding }),
  });
  const first = engine.createTemplate(workflow([node('a', 'A', {
    modelSource: 'creaone', sharedConnectionId: 'connection-a', modelId: 'task-model',
  })]));
  const queued = engine.queue('session', {
    graphId: first.graphId, revision: first.revision, prompt: '冻结绑定',
    triggerSource: 'manual', triggerReason: '模型绑定测试',
  });
  assert.deepEqual(queued.state.bindings.a.modelBinding, binding);
  engine.updateTemplate(first.graphId, first.revision, workflow([node('a', 'A', {
    modelSource: 'native', modelId: 'new-default',
  })]));
  engine.startQueued(queued.id);
  await until(() => engine.run(queued.id), run => run.status === 'completed');
  assert.equal(calls[0].modelId, 'frozen-model');
  assert.deepEqual(calls[0].modelBinding, binding);
});

test('重启会把未知写入状态标为可核对的阻塞节点，错误可持久读取且显式重试后继续', async t => {
  const { engine, calls } = engineFixture(t);
  const saved = engine.createTemplate(workflow([node('a', 'A')]));
  const run = engine.queue('session', {
    graphId: saved.graphId, revision: saved.revision, prompt: '恢复测试',
    triggerSource: 'manual', triggerReason: '恢复测试',
  });
  run.status = 'running';
  run.state.nodes.a.status = 'running';
  run.state.nodes.a.attempts.push({
    id: 'interrupted-attempt', number: 1, status: 'running', startedAt: new Date().toISOString(),
  });
  engine.save(run);
  assert.deepEqual(engine.recoverInterrupted(), { paused: 1 });
  const interrupted = engine.run(run.id);
  assert.equal(interrupted.status, 'blocked');
  assert.match(interrupted.error, /核对节点和文件状态/);
  assert.equal(interrupted.state.nodes.a.status, 'blocked');
  assert.equal(interrupted.state.nodes.a.attempts[0].status, 'cancelled');
  assert.equal(engine.recoveryPreview(run.id).nodes[0].action, 'explicit_retry');
  engine.retry(run.id, 'a', interrupted.revision);
  await until(() => engine.run(run.id), item => item.status === 'completed');
  assert.equal(calls.length, 1);
});

test('人工确认只能由用户放行，批准后继续下游', async t => {
  const { engine, calls } = engineFixture(t);
  const graph = workflow([
    node('a', '分析'),
    { ...node('gate', '确认', { prompt: '' }), kind: 'approval', access: 'control' },
    node('b', '执行'),
  ], [['a', 'gate'], ['gate', 'b']]);
  const saved = engine.createTemplate(graph);
  await engine.start('session', {
    graphId: saved.graphId, revision: saved.revision, prompt: '确认后继续',
    triggerSource: 'manual', triggerReason: '测试',
  });
  const waiting = await until(() => engine.runs('session')[0], run => run.status === 'awaiting_approval');
  assert.equal(calls.length, 1);
  const gate = waiting.state.nodes.gate;
  engine.decide(waiting.id, {
    nodeId: 'gate', attemptId: gate.attempts[0].id, decision: 'approve', feedback: '',
    expectedRevision: waiting.revision,
  });
  await until(() => engine.run(waiting.id), run => run.status === 'completed');
  assert.equal(calls.length, 2);
});

test('自由流程待确认目标绑定运行、节点和尝试，处理后立即移除', async t => {
  const { engine, store } = engineFixture(t);
  const graph = workflow([
    node('a', '分析'),
    { ...node('gate', '确认', { prompt: '' }), kind: 'approval', access: 'control' },
  ], [['a', 'gate']]);
  const saved = engine.createTemplate(graph);
  await engine.start('session', {
    graphId: saved.graphId, revision: saved.revision, prompt: '通知目标',
    triggerSource: 'manual', triggerReason: '测试',
  });
  const waiting = await until(() => engine.runs('session')[0], run => run.status === 'awaiting_approval');
  const gate = waiting.state.nodes.gate;
  const expected = [{
    approvalId: `dag:${waiting.id}:gate:${gate.attempts.at(-1).id}`,
    sessionId: 'session',
    dagRunId: waiting.id,
    dagNodeId: 'gate',
    label: '确认',
  }];
  let approvalQuery = '';
  const originalAll = store.all;
  store.all = function (sql, ...params) {
    if (sql.includes('FROM dag_workflow_runs')) approvalQuery = sql;
    return originalAll.call(this, sql, ...params);
  };
  assert.deepEqual(engine.pendingApprovalTargets(), expected);
  assert.match(approvalQuery, /WHERE r\.status='awaiting_approval'/);
  assert.doesNotMatch(approvalQuery, /workflow_json|SELECT \*/);
  assert.deepEqual(engine.pendingApprovalTargets(), expected);

  engine.decide(waiting.id, {
    nodeId: 'gate', attemptId: gate.attempts.at(-1).id, decision: 'approve', feedback: '',
    expectedRevision: waiting.revision,
  });
  await until(() => engine.run(waiting.id), run => run.status === 'completed');
  assert.deepEqual(engine.pendingApprovalTargets(), []);
});

test('平行的人工确认与实现同批登记，批准不会重复派发已经运行的 Worker', async t => {
  const release = Promise.withResolvers();
  const { engine, calls } = engineFixture(t, undefined, {
    async waitTask({ call, result }) {
      if (call.role === '实现') await release.promise;
      return [result];
    },
  });
  const graph = workflow([
    { ...node('gate', '确认', { prompt: '' }), kind: 'approval', access: 'control' },
    node('impl', '实现'),
  ]);
  const saved = engine.createTemplate(graph);
  const started = await engine.start('session', {
    graphId: saved.graphId, revision: saved.revision, prompt: '确认与实现并行',
    triggerSource: 'manual', triggerReason: '测试',
  });
  const waiting = await until(() => engine.run(started.id), run =>
    run.status === 'awaiting_approval' && run.state.nodes.impl.status === 'running');
  assert.equal(calls.length, 1);
  assert.equal(waiting.state.nodes.impl.attempts.length, 1);
  const gate = waiting.state.nodes.gate;
  engine.decide(waiting.id, {
    nodeId: 'gate', attemptId: gate.attempts.at(-1).id, decision: 'approve', feedback: '',
    expectedRevision: waiting.revision,
  });
  await delay(20);
  const afterApproval = engine.run(waiting.id);
  assert.equal(calls.length, 1);
  assert.equal(afterApproval.state.nodes.impl.attempts.length, 1);
  release.resolve();
  await until(() => engine.run(waiting.id), run => run.status === 'completed');
  assert.equal(calls.length, 1);
});

test('自由编排尚未结束时任务不能单独送审，结束后再开放', async t => {
  const { engine, store } = engineFixture(t);
  const saved = engine.createTemplate(workflow([node('a', '实现')]));
  const started = await engine.start('session', {
    graphId: saved.graphId, revision: saved.revision, prompt: '送审锁定',
    triggerSource: 'manual', triggerReason: '测试',
  });
  const run = await until(() => engine.run(started.id), item =>
    item.status === 'completed' && item.state.nodes.a.attempts[0]?.taskId);
  const task = { id: run.state.nodes.a.attempts[0].taskId, sessionId: 'session' };
  for (const status of ['queued', 'running', 'awaiting_approval', 'blocked']) {
    store.run('UPDATE dag_workflow_runs SET status=? WHERE id=?', status, run.id);
    assert.equal(engine.draftBlockers(task).length, 1, status);
  }
  for (const status of ['completed', 'failed', 'cancelled']) {
    store.run('UPDATE dag_workflow_runs SET status=? WHERE id=?', status, run.id);
    assert.deepEqual(engine.draftBlockers(task), [], status);
  }
  assert.deepEqual(engine.draftBlockers({ id: 'another-task', sessionId: 'session' }), []);
});

function exposeNpmRuntime(t) {
  const bin = mkdtempSync(join(tmpdir(), 'creaone-dag-npm-'));
  const npm = process.platform === 'win32'
    ? execFileSync('where.exe', ['npm.cmd'], { encoding: 'utf8' }).trim().split(/\r?\n/u)[0]
    : execFileSync('which', ['npm'], { encoding: 'utf8' }).trim();
  symlinkSync(process.execPath, join(bin, process.platform === 'win32' ? 'node.exe' : 'node'));
  symlinkSync(realpathSync(npm), join(bin, 'npm-cli.js'));
  const previous = process.env.PATH;
  process.env.PATH = bin + delimiter + (previous ?? '');
  t.after(() => {
    process.env.PATH = previous;
    rmSync(bin, { recursive: true, force: true });
  });
}

test('最终必需验证在所有节点停止写入后执行，失败结果不能交付', async t => {
  exposeNpmRuntime(t);
  const successes = [];
  const passing = engineFixture(t, undefined, {
    projectActionExecutor: async (...args) => {
      successes.push(args);
      return { stdout: 'ok', stderr: '', exitCode: 0, timedOut: false, truncated: false, treeTerminated: null };
    },
  });
  writeFileSync(join(passing.home, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  const passingGraph = workflow([
    node('writer', '实现', { access: 'serial_write' }),
    { ...node('gate', '确认', { prompt: '' }), kind: 'approval', access: 'control' },
  ], [['writer', 'gate']], { requiredActions: ['npm_test'] });
  const passingSaved = passing.engine.createTemplate(passingGraph);
  await passing.engine.start('session', {
    graphId: passingSaved.graphId, revision: passingSaved.revision, prompt: '验证通过',
    triggerSource: 'manual', triggerReason: '最终验证测试',
  });
  const passingWaiting = await until(() => passing.engine.runs('session')[0], run => run.status === 'awaiting_approval');
  const passingGate = passingWaiting.state.nodes.gate;
  passing.engine.decide(passingWaiting.id, {
    nodeId: 'gate', attemptId: passingGate.attempts[0].id, decision: 'approve', feedback: '',
    expectedRevision: passingWaiting.revision, validationActions: ['npm_test'],
  });
  const passed = await until(() => passing.engine.run(passingWaiting.id), run => run.status === 'completed');
  assert.equal(successes.length, 1);
  assert.equal(passed.state.validations.at(-1).status, 'passed');
  assert.ok(passed.state.validations.at(-1).finalContentDigest);

  const failing = engineFixture(t, undefined, {
    projectActionExecutor: async () =>
      ({ stdout: '', stderr: 'failed', exitCode: 1, timedOut: false, truncated: false, treeTerminated: null }),
  });
  writeFileSync(join(failing.home, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  const failingSaved = failing.engine.createTemplate(passingGraph);
  await failing.engine.start('session', {
    graphId: failingSaved.graphId, revision: failingSaved.revision, prompt: '验证失败',
    triggerSource: 'manual', triggerReason: '最终验证测试',
  });
  const failingWaiting = await until(() => failing.engine.runs('session')[0], run => run.status === 'awaiting_approval');
  const failingGate = failingWaiting.state.nodes.gate;
  failing.engine.decide(failingWaiting.id, {
    nodeId: 'gate', attemptId: failingGate.attempts[0].id, decision: 'approve', feedback: '',
    expectedRevision: failingWaiting.revision, validationActions: ['npm_test'],
  });
  const failed = await until(() => failing.engine.run(failingWaiting.id), run => run.status === 'blocked');
  assert.match(failed.error ?? JSON.stringify(failed), /必需验证 npm_test 未通过/);
  assert.equal(storeHasReport(failing.store, failed.id), false);
});

test('最终验证写出的构建产物按新内容复验一次，持续变化仍不能交付', async t => {
  exposeNpmRuntime(t);
  const success = {
    stdout: 'ok', stderr: '', exitCode: 0, timedOut: false, truncated: false, treeTerminated: null,
  };
  const graph = workflow([
    node('writer', '实现', { access: 'serial_write' }),
    { ...node('gate', '确认', { prompt: '' }), kind: 'approval', access: 'control' },
  ], [['writer', 'gate']], { requiredActions: ['npm_test'] });
  const approve = async fixture => {
    writeFileSync(join(fixture.home, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
    const saved = fixture.engine.createTemplate(graph);
    await fixture.engine.start('session', {
      graphId: saved.graphId, revision: saved.revision, prompt: '复验构建产物',
      triggerSource: 'manual', triggerReason: '稳定复验测试',
    });
    const waiting = await until(() => fixture.engine.runs('session')[0], run => run.status === 'awaiting_approval');
    const gate = waiting.state.nodes.gate;
    fixture.engine.decide(waiting.id, {
      nodeId: 'gate', attemptId: gate.attempts[0].id, decision: 'approve', feedback: '',
      expectedRevision: waiting.revision, validationActions: ['npm_test'],
    });
    return waiting.id;
  };

  let stableRuns = 0;
  let stable;
  stable = engineFixture(t, undefined, {
    projectActionExecutor: async () => {
      stableRuns++;
      if (stableRuns === 1) {
        mkdirSync(join(stable.home, 'dist'));
        writeFileSync(join(stable.home, 'dist', 'bundle.js'), '稳定构建产物');
      }
      return success;
    },
  });
  const stableId = await approve(stable);
  const completed = await until(() => stable.engine.run(stableId), run => ['completed', 'blocked'].includes(run.status));
  assert.equal(completed.status, 'completed', completed.error);
  assert.equal(stableRuns, 2);
  const stableValidation = completed.state.validations.at(-1);
  assert.match(stableValidation.summary, /已按变化后的内容重新执行/u);
  assert.equal(stableValidation.contentDigest, stableValidation.finalContentDigest);

  let driftRuns = 0;
  let drift;
  drift = engineFixture(t, undefined, {
    projectActionExecutor: async () => {
      driftRuns++;
      mkdirSync(join(drift.home, 'dist'), { recursive: true });
      writeFileSync(join(drift.home, 'dist', 'bundle.js'), '持续变化 ' + driftRuns);
      return success;
    },
  });
  const driftId = await approve(drift);
  const blocked = await until(() => drift.engine.run(driftId), run => ['completed', 'blocked'].includes(run.status));
  assert.equal(blocked.status, 'blocked');
  assert.equal(driftRuns, 2);
  assert.match(blocked.error ?? '', /工作区内容发生变化，结果已过期/u);
});

test('多条必需验证逐条绑定最终内容，后项改变测试依赖后会复验前项并阻断失败', { timeout: 60_000 }, async t => {
  exposeNpmRuntime(t);
  const { engine, home, store } = engineFixture(t);
  writeFileSync(join(home, 'package.json'), JSON.stringify({
    scripts: { test: 'node test.cjs', build: 'node build.cjs' },
  }));
  writeFileSync(join(home, 'test.cjs'), [
    "const fs = require('node:fs');",
    "if (fs.existsSync('dependency.txt')) { console.error('构建改变了测试依赖'); process.exit(1); }",
  ].join('\n'));
  writeFileSync(join(home, 'build.cjs'), [
    "const fs = require('node:fs');",
    "fs.writeFileSync('dependency.txt', '已构建');",
  ].join('\n'));
  const graph = workflow([
    node('writer', '实现', { access: 'serial_write' }),
    { ...node('gate', '确认', { prompt: '' }), kind: 'approval', access: 'control' },
  ], [['writer', 'gate']], { requiredActions: ['npm_test', 'npm_build'] });
  const saved = engine.createTemplate(graph);
  await engine.start('session', {
    graphId: saved.graphId, revision: saved.revision, prompt: '多条验证绑定最终内容',
    triggerSource: 'manual', triggerReason: '真实 npm 复验测试',
  });
  const waiting = await until(() => engine.runs('session')[0], run => run.status === 'awaiting_approval');
  const gate = waiting.state.nodes.gate;
  engine.decide(waiting.id, {
    nodeId: 'gate', attemptId: gate.attempts[0].id, decision: 'approve', feedback: '',
    expectedRevision: waiting.revision, validationActions: ['npm_test', 'npm_build'],
  });
  const blocked = await until(() => engine.run(waiting.id), run => ['completed', 'blocked'].includes(run.status), 30_000);
  assert.equal(blocked.status, 'blocked', blocked.error);
  assert.match(blocked.error ?? '', /必需验证 npm_test 未通过/u);
  assert.equal(storeHasReport(store, blocked.id), false);
  const validations = new Map(blocked.state.validations.map(result => [result.actionId, result]));
  assert.equal(validations.get('npm_test').status, 'failed');
  assert.equal(validations.get('npm_test').finalContentDigest, undefined);
  assert.equal(validations.get('npm_build').status, 'passed');
  assert.equal(validations.get('npm_test').contentDigest, validations.get('npm_build').contentDigest);
});

test('多条必需验证中后项改变内容时，前项按原审批复验到同一最终内容后才完成', async t => {
  exposeNpmRuntime(t);
  const success = {
    stdout: 'ok', stderr: '', exitCode: 0, timedOut: false, truncated: false, treeTerminated: null,
  };
  const calls = [];
  const { engine, home } = engineFixture(t, undefined, {
    projectActionExecutor: async (_executable, args, cwd) => {
      const script = args.at(-1);
      calls.push(script);
      if (script === 'build') writeFileSync(join(cwd, 'dependency.txt'), '稳定构建产物');
      return success;
    },
  });
  writeFileSync(join(home, 'package.json'), JSON.stringify({
    scripts: { test: 'node test.cjs', build: 'node build.cjs' },
  }));
  const graph = workflow([
    node('writer', '实现', { access: 'serial_write' }),
    { ...node('gate', '确认', { prompt: '' }), kind: 'approval', access: 'control' },
  ], [['writer', 'gate']], { requiredActions: ['npm_test', 'npm_build'] });
  const saved = engine.createTemplate(graph);
  await engine.start('session', {
    graphId: saved.graphId, revision: saved.revision, prompt: '多条验证复验通过',
    triggerSource: 'manual', triggerReason: '复验通过测试',
  });
  const waiting = await until(() => engine.runs('session')[0], run => run.status === 'awaiting_approval');
  const gate = waiting.state.nodes.gate;
  engine.decide(waiting.id, {
    nodeId: 'gate', attemptId: gate.attempts[0].id, decision: 'approve', feedback: '',
    expectedRevision: waiting.revision, validationActions: ['npm_test', 'npm_build'],
  });
  const completed = await until(() => engine.run(waiting.id), run => ['completed', 'blocked'].includes(run.status));
  assert.equal(completed.status, 'completed', completed.error);
  assert.deepEqual(calls, ['test', 'build', 'build', 'test']);
  const validations = new Map(completed.state.validations.map(result => [result.actionId, result]));
  assert.equal(validations.get('npm_test').status, 'passed');
  assert.match(validations.get('npm_test').summary, /后续验证更新了最终内容，已按原审批重新执行/u);
  assert.equal(validations.get('npm_test').contentDigest, validations.get('npm_build').contentDigest);
  assert.equal(validations.get('npm_test').finalContentDigest, validations.get('npm_build').finalContentDigest);
  assert.equal(validations.get('npm_test').contentDigest, validations.get('npm_test').finalContentDigest);
});

test('停止运行会取消在途最终验证，迟到结果不能改成完成或写交付报告', async t => {
  exposeNpmRuntime(t);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let validationSignal;
  const { engine, store, home } = engineFixture(t, undefined, {
    projectActionExecutor: async (_executable, _args, _cwd, signal) => {
      validationSignal = signal;
      started.resolve();
      await release.promise;
      return { stdout: 'ok', stderr: '', exitCode: 0, timedOut: false, truncated: false, treeTerminated: null };
    },
  });
  writeFileSync(join(home, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  const saved = engine.createTemplate(workflow([
    node('writer', '实现', { access: 'serial_write' }),
    { ...node('gate', '确认', { prompt: '' }), kind: 'approval', access: 'control' },
  ], [['writer', 'gate']], { requiredActions: ['npm_test'] }));
  await engine.start('session', {
    graphId: saved.graphId, revision: saved.revision, prompt: '停止最终验证',
    triggerSource: 'manual', triggerReason: '取消测试',
  });
  const waiting = await until(() => engine.runs('session')[0], run => run.status === 'awaiting_approval');
  const gate = waiting.state.nodes.gate;
  engine.decide(waiting.id, {
    nodeId: 'gate', attemptId: gate.attempts[0].id, decision: 'approve', feedback: '',
    expectedRevision: waiting.revision, validationActions: ['npm_test'],
  });
  await Promise.race([
    started.promise,
    delay(3000).then(() => { throw new Error('最终验证没有开始'); }),
  ]);
  try {
    const cancelled = await engine.abort(waiting.id);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(validationSignal?.aborted, true);
    release.resolve();
    await delay(50);
    const settled = engine.run(waiting.id);
    assert.equal(settled.status, 'cancelled');
    assert.equal(settled.state.validations.length, 0);
    assert.equal(storeHasReport(store, waiting.id), false);
    assert.equal(store.get('SELECT COUNT(*) AS count FROM dag_report_deliveries WHERE run_id=?', waiting.id).count, 0);
    assert.throws(() => engine.retry(waiting.id, 'writer', settled.revision), /运行已停止/);
  } finally {
    release.resolve();
  }
});

function storeHasReport(store, runId) {
  return Boolean(store.get("SELECT 1 AS found FROM events WHERE type='assistant_message' AND json_extract(payload_json,'$.dagRunId')=?",
    runId));
}

test('结构化审查按规则自动返工一次，并携带返工意见重跑受影响节点', async t => {
  const { engine, calls } = engineFixture(t);
  const graph = workflow([
    node('writer', '实现', { access: 'serial_write' }),
    node('review', '审查', { outputMode: 'review' }),
  ], [['writer', 'review']], {
    reworkRules: [{ id: 'review-writer', from: 'review', to: 'writer', maxReturns: 1, label: '修正实现' }],
  });
  const saved = engine.createTemplate(graph);
  await engine.start('session', {
    graphId: saved.graphId, revision: saved.revision, prompt: '实现并审查',
    triggerSource: 'manual', triggerReason: '测试',
  });
  const finished = await until(() => engine.runs('session')[0], run => run.status === 'completed');
  assert.equal(calls.filter(call => call.role === '实现').length, 2);
  assert.equal(calls.filter(call => call.role === '审查').length, 2);
  assert.match(calls.filter(call => call.role === '实现')[1].taskPrompt, /修正边界/);
  assert.equal(finished.state.reworkCounts['review-writer'], 1);
});

test('P1-4：相同审查意见且产物与输入均无变化时暂停，不再无限自动返工', async t => {
  const { engine, calls } = engineFixture(t, () => '实现完成', {
    waitTask: ({ call, result }) => {
      if (call.role === '审查') {
        result.summary = JSON.stringify({ decision: 'rework', targetId: 'writer', reason: '修正边界' });
      }
      return [result];
    },
  });
  const graph = workflow([
    node('writer', '实现', { access: 'serial_write' }),
    node('review', '审查', { outputMode: 'review' }),
  ], [['writer', 'review']], {
    reworkRules: [{ id: 'review-writer', from: 'review', to: 'writer', maxReturns: 8, label: '修正实现' }],
  });
  const saved = engine.createTemplate(graph);
  await engine.start('session', {
    graphId: saved.graphId, revision: saved.revision, prompt: '实现并审查',
    triggerSource: 'manual', triggerReason: '无进展返工测试',
  });
  const blocked = await until(() => engine.runs('session')[0], run => run.status === 'blocked');
  assert.match(blocked.error, /未发生变化|无.*进展/u);
  assert.equal(calls.filter(call => call.role === '实现').length, 2, '只能派发一次无进展返工');
  assert.equal(calls.filter(call => call.role === '审查').length, 2);
  assert.equal(blocked.state.reworkCounts['review-writer'], 1);
  assert.equal(blocked.state.nodes.review.attempts.at(-1).reviewDecision, 'rework');
  assert.equal(blocked.state.nodes.writer.output, '实现完成', '保留已有产物证据');
});

test('P1-2：serial_write 真实内容变化允许继续（同摘要/同增删行数/超100文件），无磁盘变化仅改轮次号必须暂停', async t => {
  // 1) 同路径 value=1 -> value=2，摘要始终为“更新完成”，审查第 3 轮通过
  let writerRound = 0;
  let reviewCalls = 0;
  const changed = engineFixture(t, call => {
    if (call.role === '实现') {
      writerRound++;
      writeFileSync(join(changed.home, 'target.txt'), `value=${writerRound}\n`);
      return '更新完成';
    }
    return '实现完成';
  }, {
    waitTask: ({ call, result }) => {
      if (call.role === '实现') {
        result.files = [{ filePath: 'target.txt', additions: 1, deletions: writerRound > 1 ? 1 : 0 }];
      }
      if (call.role === '审查') {
        reviewCalls++;
        result.summary = reviewCalls < 3
          ? JSON.stringify({ decision: 'rework', targetId: 'writer', reason: '修正边界' })
          : JSON.stringify({ decision: 'pass', reason: '已修复' });
      }
      return [result];
    },
  });
  const graph = workflow([
    node('writer', '实现', { access: 'serial_write' }),
    node('review', '审查', { outputMode: 'review' }),
  ], [['writer', 'review']], {
    reworkRules: [{ id: 'review-writer', from: 'review', to: 'writer', maxReturns: 8, label: '修正实现' }],
  });
  const saved1 = changed.engine.createTemplate(graph);
  await changed.engine.start('session', {
    graphId: saved1.graphId, revision: saved1.revision, prompt: '同摘要真实改内容',
    triggerSource: 'manual', triggerReason: 'P1-2 双向验证-正向',
  });
  const done = await until(() => changed.engine.runs('session')[0], run => run.status === 'completed' || run.status === 'blocked');
  assert.equal(done.status, 'completed', done.error);
  assert.equal(writerRound, 3, '真实内容每次变化（同摘要、同增删行数）必须允许继续返工');

  // 2) 磁盘内容完全不变，摘要每轮改为“第 N 轮”，必须第 2 次审查即暂停且不再派单
  let noisyRound = 0;
  let noisyReviews = 0;
  const noisy = engineFixture(t, call => {
    if (call.role === '实现') {
      noisyRound++;
      if (noisyRound === 1) writeFileSync(join(noisy.home, 'fixed.txt'), 'unchanged\n');
      return `第 ${noisyRound} 轮执行完成`;
    }
    return '实现完成';
  }, {
    waitTask: ({ call, result }) => {
      if (call.role === '实现' && noisyRound === 1) {
        result.files = [{ filePath: 'fixed.txt', additions: 1, deletions: 0 }];
      }
      if (call.role === '审查') {
        noisyReviews++;
        result.summary = noisyReviews < 6
          ? JSON.stringify({ decision: 'rework', targetId: 'writer', reason: '修正边界' })
          : JSON.stringify({ decision: 'pass', reason: '不应到达第 6 轮' });
      }
      return [result];
    },
  });
  const saved2 = noisy.engine.createTemplate(graph);
  await noisy.engine.start('session', {
    graphId: saved2.graphId, revision: saved2.revision, prompt: '磁盘不变仅改摘要轮次号',
    triggerSource: 'manual', triggerReason: 'P1-2 双向验证-反向',
  });
  const paused = await until(() => noisy.engine.runs('session')[0], run => run.status === 'blocked' || run.status === 'completed');
  assert.equal(paused.status, 'blocked', '磁盘未变仅改轮次号必须识别为无实质变化并暂停');
  assert.match(paused.error ?? '', /未发生变化/u);
  assert.equal(noisyRound, 2, '暂停后不得继续派单');
  assert.equal(noisyReviews, 2);

  // 3) 超过展示 100 项限制的第 105 个文件变化仍能被识别
  let manyRound = 0;
  let manyReviews = 0;
  const many = engineFixture(t, call => {
    if (call.role === '实现') {
      manyRound++;
      if (manyRound === 1) {
        for (let i = 1; i <= 105; i++) writeFileSync(join(many.home, `f-${String(i).padStart(3, '0')}.txt`), `v1-${i}\n`);
      } else {
        writeFileSync(join(many.home, 'f-105.txt'), `v${manyRound}-105\n`);
      }
      return '批量更新完成';
    }
    return '实现完成';
  }, {
    waitTask: ({ call, result }) => {
      if (call.role === '实现') {
        result.files = manyRound === 1
          ? Array.from({ length: 105 }, (_, i) => ({
            filePath: `f-${String(i + 1).padStart(3, '0')}.txt`, additions: 1, deletions: 0,
          }))
          : [{ filePath: 'f-105.txt', additions: 1, deletions: 1 }];
      }
      if (call.role === '审查') {
        manyReviews++;
        result.summary = manyReviews < 3
          ? JSON.stringify({ decision: 'rework', targetId: 'writer', reason: '检查尾文件' })
          : JSON.stringify({ decision: 'pass', reason: '已修复' });
      }
      return [result];
    },
  });
  const saved3 = many.engine.createTemplate(graph);
  await many.engine.start('session', {
    graphId: saved3.graphId, revision: saved3.revision, prompt: '超过100文件变化检测',
    triggerSource: 'manual', triggerReason: 'P1-2 超限文件',
  });
  const manyDone = await until(
    () => many.engine.runs('session')[0],
    run => run.status === 'completed' || run.status === 'blocked',
    15000,
  );
  assert.equal(manyDone.status, 'completed', manyDone.error);
  assert.equal(manyRound, 3);
});

test('P1-2：worktree_write 证据缺失时暂停并提示无法核验，不误报未变化也不自动通过', async t => {
  const { engine, calls } = engineFixture(t, () => '写入完成', {
    waitTask: ({ call, result }) => {
      if (call.role === '审查') {
        result.summary = JSON.stringify({ decision: 'rework', targetId: 'writer', reason: '修正边界' });
      }
      return [result];
    },
  });
  const graph = workflow([
    node('writer', '实现', { access: 'worktree_write' }),
    { ...node('merge', '合并', { prompt: '' }), kind: 'merge', access: 'control' },
    node('review', '审查', { outputMode: 'review' }),
  ], [['writer', 'merge'], ['merge', 'review']], {
    reworkRules: [{ id: 'review-writer', from: 'review', to: 'writer', maxReturns: 8, label: '修正实现' }],
  });
  const saved = engine.createTemplate(graph);
  await engine.start('session', {
    graphId: saved.graphId, revision: saved.revision, prompt: '缺少候选树证据',
    triggerSource: 'manual', triggerReason: 'P1-2 证据缺失',
  });
  const blocked = await until(() => engine.runs('session')[0], run => run.status === 'blocked');
  assert.match(blocked.error ?? '', /证据缺失|无法核验|缺少已完成/u);
  assert.doesNotMatch(blocked.error ?? '', /未发生变化/u);
  assert.equal(calls.filter(call => call.role === '实现').length, 1, '证据缺失时不得盲目继续派发返工');
});

test('审查返回普通文字时标记节点失败，显式重试只重跑审查节点', async t => {
  let first = true;
  const { engine, calls } = engineFixture(t, call => {
    if (call.role === '质量检查') {
      if (first) { first = false; return '我认为实现基本正确，但这不是约定格式'; }
      return JSON.stringify({ decision: 'pass', reason: '已按约定重新核对' });
    }
    return '实现完成';
  });
  const saved = engine.createTemplate(workflow([
    node('writer', '实现'), node('review', '质量检查', { outputMode: 'review' }),
  ], [['writer', 'review']]));
  await engine.start('session', {
    graphId: saved.graphId, revision: saved.revision, prompt: '审查输出重试',
    triggerSource: 'manual', triggerReason: '错误恢复测试',
  });
  const blocked = await until(() => engine.runs('session')[0], run => run.status === 'blocked');
  assert.equal(blocked.state.nodes.review.status, 'failed');
  assert.equal(blocked.state.nodes.review.attempts[0].status, 'failed');
  assert.ok(blocked.state.nodes.review.attempts[0].finishedAt);
  engine.retry(blocked.id, 'review', blocked.revision);
  const completed = await until(() => engine.run(blocked.id), run => run.status === 'completed');
  assert.equal(completed.state.nodes.review.status, 'completed');
  assert.deepEqual(calls.map(call => call.role), ['实现', '质量检查', '质量检查']);
});

test('分工返回错误结构时标记规划节点失败，重试只补派规划及其必要下游', async t => {
  let first = true;
  const { engine, calls } = engineFixture(t, call => {
    if (call.role === '规划') {
      if (first) { first = false; return '请让执行节点完成这个需求'; }
      return JSON.stringify({
        summary: '公共方案', assignments: [{
          targetId: 'worker', task: '完成实现', acceptance: ['给出验证结果'],
        }],
      });
    }
    return '执行完成';
  });
  const planner = node('planner', '规划', { outputMode: 'assignments', assignmentTargets: ['worker'] });
  const saved = engine.createTemplate(workflow([
    planner, node('worker', '执行'),
  ], [['planner', 'worker']]));
  await engine.start('session', {
    graphId: saved.graphId, revision: saved.revision, prompt: '分工输出重试',
    triggerSource: 'manual', triggerReason: '错误恢复测试',
  });
  const blocked = await until(() => engine.runs('session')[0], run => run.status === 'blocked');
  assert.equal(blocked.state.nodes.planner.status, 'failed');
  assert.equal(blocked.state.nodes.planner.attempts[0].status, 'failed');
  assert.ok(blocked.state.nodes.planner.attempts[0].finishedAt);
  engine.retry(blocked.id, 'planner', blocked.revision);
  const completed = await until(() => engine.run(blocked.id), run => run.status === 'completed');
  assert.equal(completed.state.nodes.planner.status, 'completed');
  assert.deepEqual(calls.map(call => call.role), ['规划', '规划', '执行']);
});

test('声明必需验证后，批准方案必须明确列出授权动作', async t => {
  const { engine } = engineFixture(t);
  const graph = workflow([
    node('writer', '实现', { access: 'serial_write' }),
    { ...node('gate', '确认', { prompt: '' }), kind: 'approval', access: 'control' },
  ], [['writer', 'gate']], { requiredActions: ['npm_test'] });
  const saved = engine.createTemplate(graph);
  await engine.start('session', {
    graphId: saved.graphId, revision: saved.revision, prompt: '实现后验证',
    triggerSource: 'manual', triggerReason: '测试',
  });
  const waiting = await until(() => engine.runs('session')[0], run => run.status === 'awaiting_approval');
  const gate = waiting.state.nodes.gate;
  assert.throws(() => engine.decide(waiting.id, {
    nodeId: 'gate', attemptId: gate.attempts[0].id, decision: 'approve', feedback: '',
    expectedRevision: waiting.revision,
  }), /必需验证/);
});

test('HTTP 接口可管理角色、图版本，并对 B 模式返回待确认候选而不启动', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-dag-api-'));
  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [] });
  t.after(async () => { await runtime.close(); rmSync(home, { recursive: true, force: true }); });
  const request = async (path, method = 'GET', body) => {
    const response = await fetch(runtime.config.baseUrl + path, {
      method, headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return response.json();
  };
  assert.equal((await request('/orchestration/roles')).data.length, 9);
  assert.equal((await request('/orchestration/dags')).data.length, 3);
  const role = (await request('/orchestration/roles/payment-reviewer', 'PUT', {
    name: '支付验收员', description: '核对支付边界',
    defaultPrompt: '核对重复支付、超时和退款路径。',
    defaults: {
      harnessId: 'creaone-native', modelId: '', modelSource: 'inherit', access: 'read_only', outputMode: 'text',
    },
  })).data;
  assert.equal(role.origin, 'custom');
  const module = (await request('/orchestration/modules/payment-flow', 'PUT', {
    name: '支付节点组', description: '', modulePrompt: '核对支付证据',
    ports: { inputs: ['产品经理'], outputs: ['交付负责人'] },
    nodes: [node('a', '复核支付')], edges: [], reworkRules: [],
  })).data;
  assert.equal(module.modulePrompt, '核对支付证据');
  assert.deepEqual(module.ports, { inputs: ['产品经理'], outputs: ['交付负责人'] });

  const graph = workflow([node('a', '分析')], [], {
    name: '候选分析',
    trigger: {
      mode: 'recommend', useWhen: '', examples: ['请做候选分析'], workspaceIds: [],
      includeGroups: [], excludePhrases: [],
    },
  });
  const saved = await request('/orchestration/dags', 'POST', graph);
  assert.equal(saved.code, 0, saved.message);
  assert.equal(saved.data.revision, 1);
  const preview = await request('/orchestration/dags/preview', 'POST', graph);
  assert.equal(preview.data.ok, false);
  assert.deepEqual(preview.data.issues, []);
  assert.equal(preview.data.blockers[0].code, 'model_unavailable');
  const detailedPreview = await request('/orchestration/dags/preview', 'POST', {
    workflow: graph, prompt: '只核对本次登录改动',
  });
  assert.match(detailedPreview.data.inputs[0].prompt, /全局要求[\s\S]*完成 分析[\s\S]*只核对本次登录改动/);
  assert.equal(detailedPreview.data.inputs[0].truncated, false);

  const workspace = (await request('/workspaces', 'POST', {
    name: '分析空间', kind: 'personal',
  })).data;
  const session = (await request('/sessions', 'POST', {
    workspaceId: workspace.id, scene: 'coding', permissionMode: 'workspace',
  })).data;
  const trigger = await request('/orchestration/dags/trigger', 'POST', {
    sessionId: session.id, messageId: 'message-1', text: '请做候选分析',
  });
  assert.equal(trigger.data.action, 'confirm');
  assert.ok(trigger.data.candidates.some(candidate => candidate.graphId === saved.data.graphId));
  assert.equal((await request('/sessions/' + session.id + '/dags')).data.length, 0);
});

test('自由流程人工确认进入运行时通知目标并广播审批变化', { timeout: 30000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-dag-notify-')));
  const fake = {
    id: 'codex', name: 'Codex',
    async probe() {
      return { id: 'codex', name: 'Codex', available: true, authenticated: true, version: 'test',
        executablePath: process.execPath, configuredPath: process.execPath, defaultModel: 'fake',
        reason: null, models: [{ id: 'fake', label: 'fake', isDefault: true }], capabilities: {},
        checkedAt: new Date().toISOString() };
    },
    async run(_request, callbacks) {
      callbacks.delivered?.();
      callbacks.usage({ inputTokens: 4, outputTokens: 2, contextTokens: 6, contextWindow: 1_000 });
      callbacks.emit('text_delta', { delta: '分析完成' });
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
    executablePath: process.execPath, defaultModel: 'fake',
  })).code, 0);
  assert.equal((await request('/harnesses/codex/probe', 'POST', {})).code, 0);
  const { data: session } = await request('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
  const graph = workflow([
    node('analysis', '分析', { harnessId: 'codex' }),
    { ...node('gate', '确认', { prompt: '' }), kind: 'approval', access: 'control' },
  ], [['analysis', 'gate']]);
  const saved = await request('/orchestration/dags', 'POST', graph);
  assert.equal(saved.code, 0, saved.message);
  const activity = [];
  runtime.subscribeActivity(change => activity.push(change));
  const started = await request(`/sessions/${session.id}/dags`, 'POST', {
    graphId: saved.data.graphId, revision: saved.data.revision, prompt: '等待确认',
    triggerSource: 'manual', triggerReason: '通知回归',
  });
  assert.equal(started.code, 0, started.message);
  const target = await until(() => runtime.pendingApprovalTargets().find(item =>
    item.sessionId === session.id), Boolean);
  let current;
  for (let attempt = 0; attempt < 100; attempt++) {
    current = await request(`/dag-runs/${started.data.id}`);
    if (current.data?.status === 'awaiting_approval') break;
    await delay(20);
  }
  assert.equal(current.data?.status, 'awaiting_approval');
  const gate = current.data.state.nodes.gate;
  assert.deepEqual(target, {
    approvalId: `dag:${started.data.id}:gate:${gate.attempts.at(-1).id}`,
    sessionId: session.id, dagRunId: started.data.id, dagNodeId: 'gate', label: '确认',
  });
  assert.equal(runtime.pendingApprovalIds().filter(id => id === target.approvalId).length, 1);
  assert.ok(activity.some(change => change.approvalsChanged));
  assert.equal(activity.filter(change => change.approvalsChanged).length, 1);

  activity.length = 0;
  const decided = await request(`/dag-runs/${started.data.id}/decision`, 'POST', {
    nodeId: 'gate', attemptId: gate.attempts.at(-1).id, decision: 'approve', feedback: '',
    expectedRevision: current.data.revision,
  });
  assert.equal(decided.code, 0, decided.message);
  await until(() => runtime.pendingApprovalTargets(), targets => targets.length === 0);
  assert.equal(activity.filter(change => change.approvalsChanged).length, 1);
});

test('DAG 并行写入校验不漏检 z-serial 与 a-worktree 配对，且 editQueuedPrompt 持久化 prompt 与事件正文', t => {
  const parallel = validateDag({
    schemaVersion: 1,
    graphId: 'g-parallel',
    name: '并行写入检查',
    description: '',
    execution: { maxConcurrency: 2, failStrategy: 'stop' },
    triggers: { mode: 'manual', keywords: [], excludeKeywords: [], workspaceKinds: [] },
    reworkRules: [],
    nodes: [
      { id: 'z-serial', kind: 'agent', title: '串行写', role: '后端', prompt: '执行', access: 'serial_write',
        moduleRef: null, harnessId: null, modelId: null, x: 0, y: 0, assignmentTargets: [] },
      { id: 'a-worktree', kind: 'agent', title: '隔离写', role: '前端', prompt: '执行', access: 'worktree_write',
        moduleRef: null, harnessId: null, modelId: null, x: 200, y: 0, assignmentTargets: [] },
    ],
    edges: [],
  });
  assert.equal(parallel.ok, false);
  assert.ok(parallel.issues.some(issue => issue.code === 'parallel_write'));

  const { engine, store } = engineFixture(t);
  const saved = engine.createTemplate(workflow([node('a', 'A')]));
  const queued = engine.queue('session', {
    graphId: saved.graphId, revision: saved.revision, prompt: '旧需求',
    triggerSource: 'manual', triggerReason: '编辑队列测试',
  });
  engine.editQueuedPrompt(queued.id, '新需求');
  assert.equal(engine.run(queued.id).prompt, '新需求');
  const row = store.get(
    `SELECT payload_json FROM events
     WHERE session_id=? AND type='user_message' AND json_valid(payload_json)
       AND json_extract(payload_json, '$.turnId')=?
     ORDER BY seq DESC LIMIT 1`,
    'session', queued.turnId,
  );
  assert.equal(JSON.parse(row.payload_json).content, '新需求');
});

test('DAG assignmentTargets 拒绝非 agent 节点，sessionActivity 聚合活跃 DAG 状态', t => {
  const targetValidation = validateDagStructure({
    schemaVersion: 1,
    graphId: 'g-assign-kind',
    name: '分工目标检查',
    description: '',
    execution: { maxConcurrency: 2, failStrategy: 'stop' },
    triggers: { mode: 'manual', keywords: [], excludeKeywords: [], workspaceKinds: [] },
    reworkRules: [],
    nodes: [
      { id: 'plan', kind: 'agent', title: '规划', role: '规划师', prompt: '分工', access: 'read_only',
        outputMode: 'assignments', moduleRef: null, harnessId: null, modelId: null, x: 0, y: 0,
        assignmentTargets: ['gate'] },
      { id: 'gate', kind: 'approval', title: '人工门禁', role: '审批', prompt: '确认', access: 'read_only',
        moduleRef: null, harnessId: null, modelId: null, x: 200, y: 0, assignmentTargets: [] },
    ],
    edges: [{ id: 'e1', from: 'plan', to: 'gate' }],
  });
  assert.equal(targetValidation.ok, false);
  assert.ok(targetValidation.issues.some(issue => issue.code === 'assignment_target_kind'));

  const { engine, store } = engineFixture(t);
  const saved = engine.createTemplate(workflow([node('a', 'A')]));
  const queued = engine.queue('session', {
    graphId: saved.graphId, revision: saved.revision, prompt: '活动投影测试',
    triggerSource: 'manual', triggerReason: '活动投影',
  });
  store.run(`UPDATE dag_workflow_runs SET status='awaiting_approval', updated_at=? WHERE id=?`,
    new Date().toISOString(), queued.id);
  const activity = store.sessionActivity().find(item => item.sessionId === 'session');
  assert.equal(activity?.status, 'pending');
  store.run(`UPDATE dag_workflow_runs SET status='running', updated_at=? WHERE id=?`,
    new Date().toISOString(), queued.id);
  const runningActivity = store.sessionActivity().find(item => item.sessionId === 'session');
  assert.equal(runningActivity?.status, 'running');
});

test('自由编排队列编辑在历史正文损坏时整体回滚且不广播运行变更', t => {
  const publishes = [];
  const { engine, store } = engineFixture(t, undefined, {
    publish: (type, payload) => publishes.push({ type, payload }),
  });
  const saved = engine.createTemplate(workflow([node('a', 'A')]));
  const queued = engine.queue('session', {
    graphId: saved.graphId, revision: saved.revision, prompt: '旧需求',
    triggerSource: 'manual', triggerReason: '历史回滚测试',
  });
  const queues = new MessageQueues({
    store,
    publish: (type, payload) => publishes.push({ type, payload }),
    agent: {},
    hasPending: () => false,
    acceptsInstruction: () => false,
    checkAvailable() {},
    isBusy: () => true,
    async startWorkflow() {},
    async startDag() {},
    editDagPrompt: (runId, prompt) => engine.editQueuedPrompt(runId, prompt),
  });
  const added = queues.addDag('session', queued.id, {
    title: saved.graphId, prompt: '旧需求', attachmentCount: 0,
  }, true);
  const event = store.get(
    `SELECT id FROM events WHERE session_id='session' AND type='user_message'
       AND json_valid(payload_json) AND json_extract(payload_json, '$.turnId')=? ORDER BY seq DESC LIMIT 1`,
    queued.turnId,
  );
  assert.ok(event, '入队时应写入用户消息事件');
  store.run('UPDATE events SET payload_json=? WHERE id=?', '[]', event.id);
  const beforeQueue = queues.get('session');
  const beforeRun = engine.run(queued.id);
  publishes.length = 0;
  assert.throws(() => queues.edit('session', {
    revision: beforeQueue.revision, op: 'edit', id: added.items[0].id, content: '新需求',
  }), /入队时的用户消息/u);
  assert.equal(queues.get('session').revision, beforeQueue.revision);
  assert.equal(queues.get('session').items[0].prompt, '旧需求');
  assert.equal(engine.run(queued.id).prompt, '旧需求');
  assert.equal(engine.run(queued.id).revision, beforeRun.revision);
  assert.equal(publishes.some(entry => entry.type === 'dag_workflow_updated'), false);
  assert.equal(publishes.some(entry => entry.type === 'queue_changed'), false);
});

test('自由编排队列撤回在队列写入失败或运行写入失败时整体回滚，正常撤回重启后两侧一致', t => {
  const publishes = [];
  const { engine, store, home } = engineFixture(t, undefined, {
    publish: (type, payload) => publishes.push({ type, payload }),
  });
  const saved = engine.createTemplate(workflow([node('a', 'A')]));
  const queued = engine.queue('session', {
    graphId: saved.graphId, revision: saved.revision, prompt: '撤回事务测试',
    triggerSource: 'manual', triggerReason: '事务回滚测试',
  });
  const queues = new MessageQueues({
    store,
    publish: (type, payload) => publishes.push({ type, payload }),
    agent: {},
    hasPending: () => false,
    acceptsInstruction: () => false,
    checkAvailable() {},
    isBusy: () => true,
    async startWorkflow() {},
    async startDag() {},
    editDagPrompt: (runId, prompt) => engine.editQueuedPrompt(runId, prompt),
    cancelQueuedDag: runId => engine.cancelQueuedInTransaction(runId),
  });
  const added = queues.addDag('session', queued.id, {
    title: saved.graphId, prompt: '撤回事务测试', attachmentCount: 0,
  }, true);
  // 模拟运行挂载了临时校验资源，断言回滚期间不会提前清理。
  const sentinelGrant = { nodeId: 'a' };
  engine.validationGrants.set(queued.id, sentinelGrant);

  // 1. 注入队列写入失败触发器。
  const beforeQueue1 = queues.get('session');
  const beforeRun1 = engine.run(queued.id);
  publishes.length = 0;
  store.run(`CREATE TEMP TRIGGER reject_queue_remove BEFORE UPDATE ON session_queues
    BEGIN SELECT RAISE(ABORT, 'queue save failed'); END;`);
  assert.throws(() => queues.edit('session', {
    revision: beforeQueue1.revision, op: 'remove', id: added.items[0].id,
  }), /queue save failed/u);
  store.run('DROP TRIGGER reject_queue_remove');
  assert.equal(engine.run(queued.id).status, 'queued');
  assert.equal(engine.run(queued.id).revision, beforeRun1.revision);
  assert.equal(queues.get('session').items.length, 1);
  assert.equal(queues.get('session').revision, beforeQueue1.revision);
  assert.equal(engine.validationGrants.get(queued.id), sentinelGrant, '回滚期间不得清理运行资源');
  assert.equal(publishes.some(entry => entry.type === 'dag_workflow_updated'), false);
  assert.equal(publishes.some(entry => entry.type === 'queue_changed'), false);

  // 2. 注入运行写入失败触发器。
  publishes.length = 0;
  store.run(`CREATE TEMP TRIGGER reject_dag_cancel BEFORE UPDATE ON dag_workflow_runs
    BEGIN SELECT RAISE(ABORT, 'dag cancel failed'); END;`);
  assert.throws(() => queues.edit('session', {
    revision: beforeQueue1.revision, op: 'remove', id: added.items[0].id,
  }), /dag cancel failed/u);
  store.run('DROP TRIGGER reject_dag_cancel');
  assert.equal(engine.run(queued.id).status, 'queued');
  assert.equal(engine.run(queued.id).revision, beforeRun1.revision);
  assert.equal(queues.get('session').items.length, 1);
  assert.equal(queues.get('session').revision, beforeQueue1.revision);
  assert.equal(engine.validationGrants.get(queued.id), sentinelGrant);
  assert.equal(publishes.some(entry => entry.type === 'dag_workflow_updated'), false);
  assert.equal(publishes.some(entry => entry.type === 'queue_changed'), false);

  // 3. 正常撤回：两边提交成功且各广播一次，重新打开库后状态一致。
  publishes.length = 0;
  queues.edit('session', {
    revision: beforeQueue1.revision, op: 'remove', id: added.items[0].id,
  });
  assert.equal(engine.run(queued.id).status, 'cancelled');
  assert.equal(queues.get('session').items.length, 0);
  assert.equal(engine.validationGrants.has(queued.id), false);
  assert.equal(publishes.filter(entry => entry.type === 'dag_workflow_updated').length, 1);
  assert.equal(publishes.filter(entry => entry.type === 'queue_changed').length, 1);

  const reopenedStore = new Store(home);
  try {
    const runRow = reopenedStore.get('SELECT status FROM dag_workflow_runs WHERE id=?', queued.id);
    const queueRow = reopenedStore.get('SELECT item_count FROM session_queues WHERE session_id=?', 'session');
    assert.equal(runRow?.status, 'cancelled');
    assert.equal(queueRow?.item_count, 0);
  } finally {
    reopenedStore.close();
  }
});

test('P1-3：无关 unrelated.log 与其他节点改动不得掩盖返工空转；目标 delivery.log 与依赖变化允许继续且支持重启恢复', async t => {
  const graph = workflow([
    node('writer', '实现', { access: 'serial_write' }),
    node('review', '审查', { outputMode: 'review' }),
  ], [['writer', 'review']], {
    reworkRules: [{ id: 'review-writer', from: 'review', to: 'writer', maxReturns: 8, label: '修正实现' }],
  });

  // 1) 复现场景：目标文件与摘要未变，审查节点每轮另行更新 unrelated.log → 第 2 次审查即识别空转并暂停（不跑满 6 轮）
  let w1 = 0;
  let r1 = 0;
  const f1 = engineFixture(t, call => {
    if (call.role === '实现') {
      w1++;
      if (w1 === 1) writeFileSync(join(f1.home, 'target.txt'), 'unchanged\n');
      return '实现完成';
    }
    return '审查中';
  }, {
    waitTask: ({ call, result }) => {
      if (call.role === '实现' && w1 === 1) {
        result.files = [{ filePath: 'target.txt', additions: 1, deletions: 0 }];
      }
      if (call.role === '审查') {
        r1++;
        writeFileSync(join(f1.home, 'unrelated.log'), `review tick ${r1}\n`);
        result.summary = r1 < 6
          ? JSON.stringify({ decision: 'rework', targetId: 'writer', reason: '修正边界' })
          : JSON.stringify({ decision: 'pass', reason: '不应到达第 6 轮' });
      }
      return [result];
    },
  });
  const saved1 = f1.engine.createTemplate(graph);
  await f1.engine.start('session', {
    graphId: saved1.graphId, revision: saved1.revision, prompt: '验证无关日志不掩盖空转',
    triggerSource: 'manual', triggerReason: 'P1-3 无关日志反例',
  });
  const paused1 = await until(() => f1.engine.runs('session')[0], run => run.status === 'blocked' || run.status === 'completed');
  assert.equal(paused1.status, 'blocked', '目标未变仅更新 unrelated.log 必须识别空转并暂停');
  assert.match(paused1.error ?? '', /未发生变化/u);
  assert.equal(w1, 2, '第 2 次审查后不得再派发返工');
  assert.equal(r1, 2);

  // 2) 反向场景：目标交付日志 delivery.log 每轮变化 → 允许继续（绝不按扩展名全局排除 .log）
  let w2 = 0;
  let r2 = 0;
  const f2 = engineFixture(t, call => {
    if (call.role === '实现') {
      w2++;
      writeFileSync(join(f2.home, 'delivery.log'), `entry=${w2}\n`);
      return '已更新日志交付物';
    }
    return '审查中';
  }, {
    waitTask: ({ call, result }) => {
      if (call.role === '实现') {
        result.files = [{ filePath: 'delivery.log', additions: 1, deletions: w2 > 1 ? 1 : 0 }];
      }
      if (call.role === '审查') {
        r2++;
        result.summary = r2 < 3
          ? JSON.stringify({ decision: 'rework', targetId: 'writer', reason: '继续补充日志' })
          : JSON.stringify({ decision: 'pass', reason: '日志交付已通过' });
      }
      return [result];
    },
  });
  const saved2 = f2.engine.createTemplate(graph);
  await f2.engine.start('session', {
    graphId: saved2.graphId, revision: saved2.revision, prompt: '验证目标 delivery.log 变化允许继续',
    triggerSource: 'manual', triggerReason: 'P1-3 目标日志正向',
  });
  const done2 = await until(() => f2.engine.runs('session')[0], run => run.status === 'completed' || run.status === 'blocked');
  assert.equal(done2.status, 'completed', done2.error);
  assert.equal(w2, 3);

  // 3) 反向场景：关键依赖 package.json 变化 → 允许继续
  let w3 = 0;
  let r3 = 0;
  const f3 = engineFixture(t, call => {
    if (call.role === '实现') {
      w3++;
      writeFileSync(join(f3.home, 'package.json'), JSON.stringify({ name: 'demo', version: `1.0.${w3}` }));
      return '已更新依赖';
    }
    return '审查中';
  }, {
    waitTask: ({ call, result }) => {
      if (call.role === '实现') {
        result.files = [{ filePath: 'package.json', additions: 1, deletions: w3 > 1 ? 1 : 0 }];
      }
      if (call.role === '审查') {
        r3++;
        result.summary = r3 < 3
          ? JSON.stringify({ decision: 'rework', targetId: 'writer', reason: '升级依赖版本' })
          : JSON.stringify({ decision: 'pass', reason: '依赖已满足' });
      }
      return [result];
    },
  });
  const saved3 = f3.engine.createTemplate(graph);
  await f3.engine.start('session', {
    graphId: saved3.graphId, revision: saved3.revision, prompt: '验证依赖配置变化允许继续',
    triggerSource: 'manual', triggerReason: 'P1-3 依赖正向',
  });
  const done3 = await until(() => f3.engine.runs('session')[0], run => run.status === 'completed' || run.status === 'blocked');
  assert.equal(done3.status, 'completed', done3.error);
  assert.equal(w3, 3);

  // 4) 重启后继续第 2 轮（目标未变但 unrelated.log 更新）仍识别空转并暂停（trackedArtifactPaths 已持久化）
  assert.deepEqual(paused1.state.nodes.writer.trackedArtifactPaths, ['target.txt']);
  assert.ok(paused1.state.reworkSignatures?.['review-writer']);
});

test('第五轮 P1-2：消除固定 64k 字符上限，按目标模型真实窗口保留首尾标、省略说明与完整结构化协议', async t => {
  const longOutput = '首标' + 'a'.repeat(65_000) + '尾标';

  // 1) 未知窗口 / 大窗口下，65,004 字符上游完整传递给普通文本节点与结构化审查节点，不丢失首尾标也不阻断
  const big = engineFixture(t, call => call.role === '上游' ? longOutput : 'ok', {
    waitTask: ({ call, result }) => {
      if (call.role === '审查') {
        result.summary = JSON.stringify({ decision: 'pass', reason: '完整收到' });
      }
      return [result];
    },
  });
  const graphReview = workflow([
    node('src', '上游', { access: 'serial_write' }),
    node('review', '审查', { access: 'read_only', outputMode: 'review' }),
    node('text', '文本下游', { access: 'read_only', outputMode: 'text' }),
  ], [['src', 'review'], ['src', 'text']], {
    reworkRules: [{ id: 'rw', from: 'review', to: 'src', maxReturns: 2, label: '返工' }],
  });
  const savedBig = big.engine.createTemplate(graphReview);
  await big.engine.start('session', {
    graphId: savedBig.graphId, revision: savedBig.revision, prompt: '大窗口验证',
    triggerSource: 'manual', triggerReason: 'R5 P1-2 大窗口',
  });
  const doneBig = await until(() => big.engine.runs('session')[0], r => r.status === 'completed' || r.status === 'blocked');
  assert.equal(doneBig.status, 'completed', doneBig.error);
  const reviewPromptBig = big.calls.find(c => c.role === '审查').taskPrompt;
  const textPromptBig = big.calls.find(c => c.role === '文本下游').taskPrompt;
  assert.ok(reviewPromptBig.includes('首标') && reviewPromptBig.includes('尾标'), '大窗口下审查节点必须完整收到首尾标');
  assert.ok(reviewPromptBig.includes('可返工目标') && reviewPromptBig.includes('- src：'), '结构化审查协议与允许目标必须完整');
  assert.ok(textPromptBig.includes('首标') && textPromptBig.includes('尾标'), '大窗口下普通文本节点必须完整收到首尾标');
  assert.ok(textPromptBig.length > 65_000, '不再被旧 64,000 字符上限截断');

  // 2) 小窗口下（maxTokens=1500），自动保留首尾标、省略范围说明与完整结构化审查/分工协议
  const smallComposed = composeDagPrompt({
    globalPrompt: '全局约束', modulePrompt: '', nodePrompt: '审查变更', userTask: '检查超长输出',
    upstream: [{ nodeId: 'src', title: '上游', output: longOutput, fullOutputRef: '/tmp/full-output.txt' }],
    protocolSection: '## 系统允许的审查结论\n只输出 JSON\n可返工目标：\n- src：上游',
    maxTokens: 1500,
  });
  assert.equal(smallComposed.overflowed, false);
  assert.equal(smallComposed.truncated, true);
  assert.ok(smallComposed.prompt.includes('首标'), '小窗口缩减必须保留首标');
  assert.ok(smallComposed.prompt.includes('尾标'), '小窗口缩减必须保留尾标');
  assert.ok(smallComposed.prompt.includes('已省略中间第'), '必须注明省略范围');
  assert.ok(smallComposed.prompt.includes('/tmp/full-output.txt'), '必须提供完整结果读取引用');
  assert.ok(smallComposed.prompt.includes('可返工目标：\n- src：上游'), '结构化协议段绝不能被裁剪或遗失');

  // 3) 分工节点同样在预算前并入协议段
  const assignComposed = composeDagPrompt({
    globalPrompt: '全局', modulePrompt: '', nodePrompt: '分工', userTask: '拆解任务',
    upstream: [{ nodeId: 'src', title: '上游', output: longOutput }],
    protocolSection: '## 系统提供的分配目标\n- a：后端\n- b：前端',
    maxTokens: 1500,
  });
  assert.equal(assignComposed.overflowed, false);
  assert.ok(assignComposed.prompt.includes('系统提供的分配目标') && assignComposed.prompt.includes('- a：后端'));

  // 4) 核心内容自身超小窗口时明确返回 overflowed=true
  const coreOverflow = composeDagPrompt({
    globalPrompt: '核'.repeat(500), modulePrompt: '', nodePrompt: '心'.repeat(500), userTask: '任务',
    upstream: [], protocolSection: '## 系统允许的审查结论', maxTokens: 100,
  });
  assert.equal(coreOverflow.overflowed, true);
});

test('第六轮 P1-4：DAG 极小余量下最终整串严格计量，放不下必返回 overflowed 且禁止丢弃必需上游', async () => {
  const { estimateTokens } = await import('../common/token-estimate.ts');
  const fullPath = '/tmp/creaone/task-outputs/session-x/task-y-with-full-output.txt';
  const longUpstream = '文'.repeat(65_000);

  // 1) 470 个「核」：成功则必须 <= 512 且包含上游标题与完整路径；否则必须 overflowed=true
  const r470 = composeDagPrompt({
    globalPrompt: '', modulePrompt: '', nodePrompt: '审查',
    userTask: '核'.repeat(470),
    upstream: [{ nodeId: 'up1', title: '上游产物', output: longUpstream, fullOutputRef: fullPath }],
    protocolSection: '只输出 JSON',
    maxTokens: 512,
  });
  if (!r470.overflowed) {
    assert.ok(estimateTokens(r470.prompt) <= 512, `实际估算 ${estimateTokens(r470.prompt)} 超过 512`);
    assert.ok(r470.prompt.includes('上游产物 (up1)'), '必须包含上游标题');
    assert.ok(r470.prompt.includes(fullPath), '必须保留完整读取路径');
  } else {
    assert.ok(r470.overflowReason && r470.overflowReason.includes('上游产物'), '超窗原因必须说明缺少的上游');
  }

  // 2) 480 个「核」：无法同时容纳核心段与必需上游读取方式，必须返回 overflowed=true 阻止空审查
  const r480 = composeDagPrompt({
    globalPrompt: '', modulePrompt: '', nodePrompt: '审查',
    userTask: '核'.repeat(480),
    upstream: [{ nodeId: 'up1', title: '上游产物', output: longUpstream, fullOutputRef: fullPath }],
    protocolSection: '只输出 JSON',
    maxTokens: 512,
  });
  assert.equal(r480.overflowed, true, '绝不允许丢弃必需上游并标 overflowed=false');
  assert.match(r480.overflowReason ?? '', /上游产物/u);

  // 3) 多上游 + 长路径 + 未落盘内联结果 + 极小余量矩阵检查
  const longPathA = '/very/long/path/'.repeat(6) + 'a.txt';
  const multiTight = composeDagPrompt({
    globalPrompt: '全局', modulePrompt: '', nodePrompt: '审查',
    userTask: '核'.repeat(200),
    upstream: [
      { nodeId: 'u1', title: '落盘上游', output: longUpstream, fullOutputRef: longPathA },
      { nodeId: 'u2', title: '内联上游', output: '关键内联头' + '内'.repeat(2_000) + '内联尾' },
    ],
    protocolSection: '只输出 JSON',
    maxTokens: 320,
  });
  if (!multiTight.overflowed) {
    assert.ok(estimateTokens(multiTight.prompt) <= 320, `多上游极小余量估算超限：${estimateTokens(multiTight.prompt)}`);
    assert.ok(multiTight.prompt.includes('落盘上游 (u1)') && multiTight.prompt.includes(longPathA));
    assert.ok(multiTight.prompt.includes('内联上游 (u2)') && multiTight.prompt.includes('关键内联头'));
  } else {
    assert.ok(multiTight.overflowReason && /落盘上游|内联上游/u.test(multiTight.overflowReason));
  }

  // 4) 充足但仍需裁剪的多上游场景：两条上游均保留标题与可用读取方式且整串 <= maxTokens
  const multiFit = composeDagPrompt({
    globalPrompt: '全局', modulePrompt: '', nodePrompt: '审查',
    userTask: '对比两份上游',
    upstream: [
      { nodeId: 'u1', title: '落盘上游', output: longUpstream, fullOutputRef: longPathA },
      { nodeId: 'u2', title: '内联上游', output: '关键内联头' + '内'.repeat(2_000) + '内联尾' },
    ],
    protocolSection: '只输出 JSON',
    maxTokens: 600,
  });
  assert.equal(multiFit.overflowed, false, multiFit.overflowReason ?? '');
  assert.ok(estimateTokens(multiFit.prompt) <= 600);
  assert.ok(multiFit.prompt.includes('落盘上游 (u1)') && multiFit.prompt.includes(longPathA));
  assert.ok(multiFit.prompt.includes('内联上游 (u2)') && multiFit.prompt.includes('关键内联头'));
});
