import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseJobs, NON_REPLAYABLE_WRITE_JOB_TYPES, WRITE_JOB_TYPES } from '../src/storage/database-jobs.ts';

function fakeLane() {
  const lane = {
    current: undefined,
    tailKeys: new Set(),
    runs: [],
    get warm() {
      return true;
    },
    run(_home, request, done) {
      this.current = request;
      this.runs.push({ request, done });
    },
    release() {
      this.current = undefined;
    },
    async close() {
      if (this.current) {
        const cur = this.current;
        this.current = undefined;
        cur.reject(new Error('closed'));
      }
    },
  };
  return lane;
}

function attachFakeLanes(jobs) {
  const search = fakeLane();
  const pool = [fakeLane(), fakeLane(), fakeLane()];
  jobs.search = search;
  jobs.pool = pool;
  return { search, pool, all: [search, ...pool] };
}

test('A-6 调度：权威写任务集与不可盲重放集保持一致', () => {
  assert.equal(WRITE_JOB_TYPES.has('index'), true);
  assert.equal(WRITE_JOB_TYPES.has('sourceIndex'), true);
  assert.equal(WRITE_JOB_TYPES.has('versionStorage'), true);
  assert.equal(WRITE_JOB_TYPES.has('compact'), true);
  assert.equal(WRITE_JOB_TYPES.has('search'), false);
  assert.equal(NON_REPLAYABLE_WRITE_JOB_TYPES.has('versionStorage'), true);
  assert.equal(NON_REPLAYABLE_WRITE_JOB_TYPES.has('index'), false);
});

test('A-6 调度：暂挂写任务后排队 index 与 sourceIndex，释放后同一时刻最多执行一个写任务且读不饿死', async () => {
  const jobs = new DatabaseJobs('/tmp/unused-home');
  const { search, pool, all } = attachFakeLanes(jobs);
  const activeWrites = () => all.filter(l => l.current && WRITE_JOB_TYPES.has(l.current.job.type));

  const p1 = jobs.run({ type: 'storageRetention', input: { enabled: false, mode: 'interval', intervalHours: 24, dailyTime: '03:00', timeZone: 'UTC', quotaBytes: 0, maxDays: 0, keepRecent: 0, notify: false } });
  assert.equal(activeWrites().length, 1);

  // 排队两个走不同 Lane 的写任务（index -> pool, sourceIndex -> search）和一个读任务（page -> pool）
  const pIndex = jobs.run({ type: 'index' });
  const pSource = jobs.run({ type: 'sourceIndex', sessionId: 's1' });
  const pPage = jobs.run({ type: 'page', sessionId: 's1', kind: 'output', id: 'id-1', query: 'page=0' });

  // 写任务占槽期间，普通读任务必须能够立即并发派发，不得被写锁饿死
  assert.equal(activeWrites().length, 1);
  assert.equal(pool.filter(l => l.current?.job.type === 'page').length, 1);

  // 释放第一个写任务：同一轮 dispatch 绝不能同时派发 index 与 sourceIndex
  const firstWrite = search.runs[0];
  firstWrite.request.resolve('ok-retention');
  firstWrite.done();
  await p1;
  assert.equal(activeWrites().length, 1, '释放后同一时刻只能启动一个写任务');

  // 第二个写任务模拟让出（deferred=true）后再派发下一个
  const secondLane = all.find(l => l.current && WRITE_JOB_TYPES.has(l.current.job.type));
  const secondRun = secondLane.runs.at(-1);
  secondRun.done(true);
  assert.equal(activeWrites().length, 1, '让出后仍保持单写互斥');

  // 依次完成剩余写任务（其中一次走失败路径验证异常同样释放写槽）
  while (activeWrites().length > 0) {
    const lane = activeWrites()[0];
    const run = lane.runs.at(-1);
    if (run.request.job.type === 'sourceIndex') {
      run.request.reject(new Error('模拟写失败'));
    } else {
      run.request.resolve('ok');
    }
    run.done();
  }
  const pageLane = pool.find(l => l.current?.job.type === 'page');
  if (pageLane) {
    pageLane.runs.at(-1).request.resolve('ok-page');
    pageLane.runs.at(-1).done();
  }
  // 读任务完成后 foregroundBusy 变为 false，排队的 index 此时才启动，继续完成剩余写任务
  while (activeWrites().length > 0) {
    const lane = activeWrites()[0];
    const run = lane.runs.at(-1);
    if (run.request.job.type === 'sourceIndex') {
      run.request.reject(new Error('模拟写失败'));
    } else {
      run.request.resolve('ok');
    }
    run.done();
  }

  const settled = await Promise.allSettled([pIndex, pSource, pPage]);
  assert.equal(settled[0].status, 'fulfilled');
  assert.equal(settled[1].status, 'rejected');
  assert.equal(settled[2].status, 'fulfilled');
  assert.equal(activeWrites().length, 0);
  await jobs.close();
});

test('A-6 调度：compact 必须等待全部在途任务结束且独占执行，关闭后写槽清空', async () => {
  const jobs = new DatabaseJobs('/tmp/unused-home');
  const { search, pool } = attachFakeLanes(jobs);

  const pRead = jobs.run({ type: 'page', sessionId: 's1', kind: 'output', id: 'p-1', query: 'page=0' });
  const pCompact = jobs.run({ type: 'compact' });
  assert.equal(search.current, undefined, '在途读任务未结束前 compact 不得启动');

  const readRun = pool.find(l => l.current?.job.type === 'page').runs.at(-1);
  readRun.request.resolve('done');
  readRun.done();
  await pRead;
  assert.equal(search.current?.job.type, 'compact', '在途任务清空后 compact 独占启动');

  // compact 期间新读任务必须等待
  const pAfter = jobs.run({ type: 'page', sessionId: 's1', kind: 'output', id: 'p-2', query: 'page=0' });
  assert.equal(pool.some(l => l.current?.job.type === 'page'), false);

  search.runs.at(-1).request.resolve('compacted');
  search.runs.at(-1).done();
  await pCompact;
  const afterLane = pool.find(l => l.current?.job.type === 'page');
  assert.ok(afterLane, 'compact 结束后恢复派发读任务');
  afterLane.runs.at(-1).request.resolve('after-ok');
  afterLane.runs.at(-1).done();
  assert.equal(await pAfter, 'after-ok');
  await jobs.close();
  assert.equal(jobs.activeWrite, undefined, '关闭后写槽必须清空');
  await assert.rejects(() => jobs.run({ type: 'index' }), /数据库工作线程已停止/u);
});
