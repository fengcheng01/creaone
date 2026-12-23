import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseJobs } from '../src/storage/database-jobs.ts';
import { Store } from '../src/storage/db.ts';

test('历史与活动明细通过数据库 Worker 查询且结果与主线程 Store 一致', { timeout: 30_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-history-worker-'));
  const store = new Store(home);
  const jobs = new DatabaseJobs(home);
  t.after(async () => {
    await jobs.close();
    if (store.db.isOpen) store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const session = store.createSession({ workspaceId: 'personal', title: 'worker 历史查询' });
  const filler = '工具输出日志-'.repeat(180);
  store.transaction(() => {
    for (let round = 1; round <= 8; round++) {
      const turnId = `turn-${round}`;
      store.append(session.id, 'user', 'user_message', { turnId, content: `第 ${round} 轮任务` });
      for (let step = 1; step <= 120; step++) {
        const callId = `${turnId}-call-${step}`;
        store.append(session.id, 'assistant', 'tool_call', {
          turnId, callId, toolName: 'read_file', args: { path: `src/file-${step}.ts` },
        });
        store.append(session.id, 'tool', 'tool_result', {
          turnId, callId, toolName: 'read_file', ok: step % 40 !== 0, output: filler,
        });
      }
      store.append(session.id, 'assistant', 'assistant_message', { turnId, content: `第 ${round} 轮完成` });
      store.append(session.id, 'system', 'turn_completed', { turnId });
    }
  });

  const expectedHistory = store.historyPage(session.id, undefined, true);
  const expectedActivity = store.turnActivityPage(session.id, 'turn-8', 40, 40);
  const [history, activity] = await Promise.all([
    jobs.run({ type: 'history', sessionId: session.id, compact: true }),
    jobs.run({ type: 'turnActivity', sessionId: session.id, turnId: 'turn-8', offset: 40, limit: 40 }),
  ]);
  assert.deepEqual(history, expectedHistory);
  assert.deepEqual(activity, expectedActivity);
  assert.equal(activity.total, 240);
  assert.equal(activity.events.length, 40);
  assert.equal(activity.hasMore, true);
  assert.deepEqual(
    Object.keys(history.deferredActivityTurns).sort(),
    Object.keys(expectedHistory.deferredActivityTurns).sort(),
  );
  assert.equal(history.deferredActivityTurns['turn-8'].totalSteps, 120);
  assert.equal(history.deferredActivityTurns['turn-8'].failedSteps, 3);
});
