import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/storage/db.ts';
import { ProjectControlRepository } from '../src/storage/project-control-repository.ts';

function fixture(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-pc-v2-')));
  const store = new Store(home);
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-pc-ws-')));
  const workspace = store.createWorkspace({ name: '项目', kind: 'coding', rootPath: root });
  t.after(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  return { store, workspace, repo: new ProjectControlRepository(store) };
}

test('纯项目任务生命周期：创建、更新 CAS、指派 Agent、验收与归档', t => {
  const { workspace, repo } = fixture(t);
  const task = repo.createProjectTask('t-1', {
    workspaceId: workspace.id,
    title: '优化构建脚本',
    description: '缩短冷启动耗时',
    priority: 'high',
    acceptanceCriteria: [{ id: 'c1', text: '类型检查通过', required: true, status: 'unverified', evidenceRefs: [] }],
  });
  assert.equal(task.status, 'todo');
  assert.equal(task.assigneeKind, 'none');

  const updated = repo.updateProjectTask(task.id, { title: '优化构建脚本 v2' }, task.revision);
  assert.equal(updated.revision, task.revision + 1);
  assert.throws(() => repo.updateProjectTask(task.id, { title: '并发旧写' }, task.revision), { code: 40901 });

  const now = new Date().toISOString();
  const run = repo.createExecution({
    type: 'createExecution',
    run: {
      id: 'run-1', taskId: task.id, watchId: null, scheduledFor: null,
      trigger: 'task', jobKind: 'general', idempotencyKey: 'req-1',
      assignmentRevision: updated.revision + 1, configSnapshot: { harnessId: 'creaone-native' },
      workspaceId: workspace.id, sessionId: null, turnId: null,
      workflowRunId: null, dagRunId: null, worktreeId: null, worktreePath: null,
      worktreeEphemeral: false, baseSha: null, targetSha: null,
      updatesScheduleCursor: false, status: 'queued', reason: null,
      evidenceRefs: [], notifyState: 'pending', startedAt: null, endedAt: null,
      createdAt: now, updatedAt: now,
    },
    outboxRequestId: 'out-req-1',
    payload: { prompt: '执行任务' },
    expectedTaskRevision: updated.revision,
    taskStatus: 'queued',
    taskActiveRunId: 'run-1',
    assigneeKind: 'agent',
    assigneeId: 'creaone-native',
  });
  assert.equal(run.id, 'run-1');

  const outbox = repo.pendingOutbox(10);
  assert.equal(outbox.length, 1);
  const claimed = repo.claimOutbox(outbox[0].id);
  assert.equal(claimed?.state, 'dispatching');
  assert.equal(repo.claimOutbox(outbox[0].id), null);

  repo.finishRun({
    type: 'finishRun',
    runId: run.id,
    status: 'succeeded',
    eventMessage: '执行完成',
  });
  const pendingAccept = repo.task(task.id);
  assert.equal(pendingAccept.status, 'pending_acceptance');

  const accepted = repo.acceptTask(task.id, {
    requestId: 'accept-1',
    expectedRevision: pendingAccept.revision,
    resolutions: [{ id: 'c1', status: 'verified', evidenceRefs: ['ci:123'] }],
  });
  assert.equal(accepted.status, 'done');

  const archived = repo.archiveProjectTask(task.id, accepted.revision);
  assert.ok(archived.archivedAt);
  assert.equal(repo.tasks({ workspaceId: workspace.id }).items.length, 0);
});
