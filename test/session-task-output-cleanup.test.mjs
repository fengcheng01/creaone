import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { Store } from '../src/storage/db.ts';
import { createTaskOutputWriter, readTaskOutput } from '../src/storage/task-output-store.ts';
import { fixture, restoreInterruptedRun, reviewWithoutChanges, terminal } from './fixtures/workflow-pipeline-fixture.mjs';

test('第六轮 P1-5：单会话 DELETE、批量删除、工作区 DELETE、事务回滚保留与孤儿重启补清，以及长规划全链路贯通', { timeout: 60_000 }, async t => {
  const midConstraint = '重要约束666';
  const expectedSpec = `${'A'.repeat(34_000)}${midConstraint}${'B'.repeat(34_000)}`;
  const expectedTasks = '1. 后端实现独立接口校验\n2. 前端接入长规划审批展示';
  const fullPlan = `# 规格书\n${expectedSpec}\n\n# 任务拆解\n${expectedTasks}`;
  const implementPrompts = [];
  let plannerCalls = 0;

  const f = await fixture(t, ({ task }) => {
    if (task.startsWith('[planning/')) {
      plannerCalls += 1;
      return fullPlan;
    }
    if (task.startsWith('[implementing/')) {
      implementPrompts.push(task);
      return [['write_file', { path: 'e2e.txt', content: '全链路完成' }]];
    }
    if (task.startsWith('[reviewing/')) {
      return reviewWithoutChanges('frontend', 'backend');
    }
    return '已完成';
  });

  await f.configure({ requirePlanApproval: true, useWorktreeForParallel: false });
  assert.equal((await f.api(f.path, 'PATCH', { permissionMode: 'full' })).code, 0);

  // 1) 生成超 64,000 字符落盘规划 -> 重启恢复 -> 审批通过 -> 下游交接验证保留中段约束
  const started = await f.launch('全链路贯通长规划');
  assert.equal(started.code, 0, started.message);
  const awaiting = await f.latest(item => item.id === started.data.id && item.status === 'awaiting_approval');
  assert.equal(plannerCalls, 1);
  assert.equal(awaiting.specMd.length, 68_007);
  assert.ok(awaiting.specMd.includes(midConstraint));

  const targetSessionId = started.data.sessionId;
  const planStage = awaiting.stages.find(s => s.phase === 'planning');
  assert.ok(planStage?.taskId);
  const txtPath = join(f.data, 'task-outputs', targetSessionId, `${planStage.taskId}.txt`);
  const metaPath = join(f.data, 'task-outputs', targetSessionId, `${planStage.taskId}.meta.json`);
  assert.equal(existsSync(txtPath), true, '规划长输出正文文件必须落盘存在');
  assert.equal(existsSync(metaPath), true, '规划长输出元数据文件必须落盘存在');

  await restoreInterruptedRun(f, awaiting);
  const recovered = await f.api(f.workflow + started.data.id + '/recover', 'POST', {});
  assert.equal(recovered.code, 0, recovered.message);
  const afterRestart = await f.latest(item => item.id === started.data.id && item.status === 'awaiting_approval');
  assert.equal(plannerCalls, 1);
  assert.ok(afterRestart.specMd.includes(midConstraint));

  const approved = await f.api(f.workflow + started.data.id + '/approve', 'POST', { decision: 'approve' });
  assert.equal(approved.code, 0, approved.message);
  const done = await f.latest(item => item.id === started.data.id && terminal(item));
  assert.equal(done.status, 'completed', done.errorMessage ?? '');
  assert.ok(implementPrompts.some(text => text.includes('后端实现独立接口校验') || text.includes('前端接入长规划审批展示')));

  // 创建另一个无关会话的落盘长输出，验证删除目标会话不会误删其他会话文件
  const otherSession = (await f.api('/sessions', 'POST', { workspaceId: f.workspace.id })).data;
  const otherWriter = createTaskOutputWriter(f.data, otherSession.id, 'other-task-1');
  otherWriter.append('C'.repeat(65_000) + 'OTHER_END');
  const otherFinal = otherWriter.finalize();
  assert.equal(existsSync(otherFinal.outputRef.path), true);

  // 2) 调用真实 HTTP DELETE /sessions/:id 成功后，目标会话 .txt 和 .meta.json 均被清理，其他会话不受影响
  const delRes = await f.api(`/sessions/${targetSessionId}`, 'DELETE');
  assert.equal(delRes.code, 0, delRes.message);
  assert.equal(existsSync(txtPath), false, '删除会话成功后 .txt 必须被清理');
  assert.equal(existsSync(metaPath), false, '删除会话成功后 .meta.json 必须被清理');
  assert.equal(existsSync(join(f.data, 'task-outputs', targetSessionId)), false);
  assert.equal(existsSync(otherFinal.outputRef.path), true, '其他会话的长输出文件不得被误删');

  // 3) 真实 HTTP DELETE /workspaces/:id：清理该工作区下多个会话的全部 task-outputs，其他工作区不受影响
  const ws2 = (await f.api('/workspaces', 'POST', { name: '待删工作区', kind: 'coding', rootPath: f.root })).data;
  const ws2s1 = (await f.api('/sessions', 'POST', { workspaceId: ws2.id })).data;
  const ws2s2 = (await f.api('/sessions', 'POST', { workspaceId: ws2.id })).data;
  for (const [sid, tid] of [[ws2s1.id, 'ws2-t1'], [ws2s2.id, 'ws2-t2']]) {
    const w = createTaskOutputWriter(f.data, sid, tid);
    w.append('W'.repeat(65_000));
    assert.equal(w.finalize().persisted, true);
  }
  const delWs = await f.api(`/workspaces/${ws2.id}`, 'DELETE');
  assert.equal(delWs.code, 0, delWs.message);
  assert.equal(existsSync(join(f.data, 'task-outputs', ws2s1.id)), false);
  assert.equal(existsSync(join(f.data, 'task-outputs', ws2s2.id)), false);
  assert.equal(existsSync(otherFinal.outputRef.path), true, '删除其他工作区不得影响无关会话文件');

  // 4) 孤儿目录重启补清：遗留一个库里已不存在的会话目录，重启运行时后自动清除
  const orphanId = 'orphan-session-cleanup';
  const orphanDir = join(f.data, 'task-outputs', orphanId);
  mkdirSync(orphanDir, { recursive: true });
  writeFileSync(join(orphanDir, 'stale.txt'), 'stale', 'utf8');
  writeFileSync(join(orphanDir, 'stale.meta.json'), '{}', 'utf8');
  await f.restart();
  assert.equal(existsSync(orphanDir), false, '启动孤儿扫描必须自动补清残留 task-outputs 目录');
  assert.equal(existsSync(otherFinal.outputRef.path), true, '启动孤儿扫描不得误删仍存在的会话目录');
});

test('第六轮 P1-5：删除事务失败回滚时绝不清理 task-outputs，原完整正文仍可校验回读', { timeout: 30_000 }, async t => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const home = mkdtempSync(join(tmpdir(), 'creaone-r6-rollback-cleanup-'));
  const data = join(home, 'data');
  mkdirSync(data, { recursive: true });
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const store = new Store(data);
  const ws = store.createWorkspace({ name: '回滚测试', kind: 'coding', rootPath: home });
  const session = store.createSession({ workspaceId: ws.id });
  const w = createTaskOutputWriter(data, session.id, 'task-rollback');
  const fullText = 'R'.repeat(33_000) + '事务回滚保护标记' + 'S'.repeat(33_000);
  w.append(fullText);
  const finalized = w.finalize();
  assert.equal(finalized.persisted, true);
  store.createAgentTask({
    id: 'task-rollback', sessionId: session.id, parentTurnId: 't1',
    masterHarness: 'codex', workerHarness: 'codex', role: '长写', taskPrompt: '测试回滚',
    mode: 'read_only', modelId: 'm1',
  });
  store.updateAgentTask('task-rollback', {
    status: 'completed', summary: finalized.previewSummary, outputRef: finalized.outputRef,
  });
  store.close();

  // 通过独立运行时 + SessionRouter.forget 验证事务抛错回滚时不删除任何文件
  const rt = await startRuntime({ host: createKeychain(), home: data, externalHarnesses: [] });
  try {
    const authHeader = { Authorization: 'Bearer ' + rt.config.token, 'Content-Type': 'application/json' };
    // 直接确认文件在回滚前存在
    assert.equal(existsSync(finalized.outputRef.path), true);
    const metaPath = finalized.outputRef.path.replace(/\.txt$/u, '.meta.json');
    assert.equal(existsSync(metaPath), true);
    assert.equal(readFileSync(finalized.outputRef.path, 'utf8').includes('事务回滚保护标记'), true);

    // 删除一个不存在的会话（事务抛 40401）绝不能影响现有会话
    const badDel = await fetch(rt.config.baseUrl + '/sessions/nonexistent-session', {
      method: 'DELETE', headers: authHeader,
    });
    assert.notEqual((await badDel.json()).code, 0);
    assert.equal(readTaskOutput(data, session.id, 'task-rollback', null, finalized.outputRef), fullText);
  } finally {
    await rt.close();
  }

  // 直接验证 SessionRouter.forget 在 remove() 抛错回滚时完整保留 task-outputs
  const { SessionRouter } = await import('../src/runtime/harnesses/session-router.ts');
  const { OrchestratorEngine } = await import('../src/runtime/orchestrator.ts');
  const { PermissionGate } = await import('../src/runtime/permission-gate.ts');
  const { GitCheckpoints } = await import('../src/storage/git-checkpoints.ts');
  const s2 = new Store(data);
  const orchestrator = new OrchestratorEngine({
    store: s2, home: data, publish: () => {}, isMasterActive: () => false,
    gate: new PermissionGate(() => {}),
    registry: { get: () => ({ async run() {} }) },
  });
  const router = new SessionRouter({
    store: s2, checkpoints: new GitCheckpoints(s2), orchestrator,
    native: { loop: { forget() {}, isActive: () => false } },
    registry: { has: () => false },
    publish: () => {},
  });
  try {
    await assert.rejects(
      () => router.forget([session.id], () => { throw new Error('模拟删除事务失败回滚'); }),
      /模拟删除事务失败回滚/u,
    );
    assert.equal(existsSync(finalized.outputRef.path), true, '事务回滚后 .txt 必须保留');
    assert.equal(
      orchestrator.readTaskOutput(session.id, 'task-rollback'),
      fullText,
      '事务回滚后完整正文必须仍可校验回读',
    );
  } finally {
    await orchestrator.close();
    s2.close();
  }
});
