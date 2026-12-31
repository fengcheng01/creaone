import assert from 'node:assert/strict';
import test from 'node:test';
import { qualifyContextUsage } from '../src/runtime/harnesses/context-usage.ts';

const observation = {
  tokens: 5_450,
  state: 'effective',
  externalSessionId: 'native-thread-1',
  harnessId: 'codex',
  modelId: 'large',
  modelSource: 'native',
  routeId: '',
  compactionEpoch: 2,
  observedAt: '2026-12-31T00:00:00.000Z',
};

test('上下文占用只在实际原生线程和未变化的压缩代次内有效', () => {
  assert.deepEqual(qualifyContextUsage(observation, {
    externalSessionId: 'native-thread-1',
    harnessId: 'codex',
    routeId: '',
    compactionEpoch: 2,
  }), { state: 'effective', tokens: 5_450 });

  assert.deepEqual(qualifyContextUsage(observation, {
    externalSessionId: 'native-thread-1',
    harnessId: 'codex',
    routeId: '',
    compactionEpoch: 3,
  }), { state: 'stale' }, '原生压缩后不得继续使用旧代次读数');

  assert.deepEqual(qualifyContextUsage(observation, {
    externalSessionId: 'native-thread-2',
    harnessId: 'codex',
    routeId: '',
    compactionEpoch: 2,
  }), { state: 'stale' }, '不同原生线程不能共享占用读数');
});

test('模型切换保留同一原生线程的占用证据，但缺字段或归因不明时返回 unknown', () => {
  assert.deepEqual(qualifyContextUsage(observation, {
    externalSessionId: 'native-thread-1',
    harnessId: 'codex',
    routeId: '',
    compactionEpoch: 2,
  }), { state: 'effective', tokens: 5_450 }, '模型切换仍须用真实占用比较新目标窗口');

  assert.deepEqual(qualifyContextUsage(undefined, {
    externalSessionId: 'native-thread-1',
    harnessId: 'codex',
    routeId: '',
    compactionEpoch: 2,
  }), { state: 'unknown' });
  assert.deepEqual(qualifyContextUsage({ ...observation, externalSessionId: '' }, {
    externalSessionId: 'native-thread-1',
    harnessId: 'codex',
    routeId: '',
    compactionEpoch: 2,
  }), { state: 'unknown' });
});
