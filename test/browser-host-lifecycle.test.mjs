import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_HIDDEN_WINDOW_IDLE_MS,
  DEFAULT_MAX_HIDDEN_MEMORY_MB,
  DEFAULT_MAX_HIDDEN_WINDOWS,
  selectHiddenWindowsToEvict,
  shouldThrottleHiddenWindow,
} from '../electron/browser-host-lifecycle.ts';

test('隐藏工作浏览器默认预算与节流判定符合预期', () => {
  assert.equal(DEFAULT_HIDDEN_WINDOW_IDLE_MS, 5 * 60_000);
  assert.equal(DEFAULT_MAX_HIDDEN_WINDOWS, 2);
  assert.equal(DEFAULT_MAX_HIDDEN_MEMORY_MB, 256);

  assert.equal(shouldThrottleHiddenWindow({ destroyed: false, visible: false, interaction: 0, handoffPending: false }), true);
  assert.equal(shouldThrottleHiddenWindow({ destroyed: false, visible: true, interaction: 0, handoffPending: false }), false);
  assert.equal(shouldThrottleHiddenWindow({ destroyed: false, visible: false, interaction: 1, handoffPending: false }), false);
  assert.equal(shouldThrottleHiddenWindow({ destroyed: false, visible: false, interaction: 0, handoffPending: true }), false);
  assert.equal(shouldThrottleHiddenWindow({ destroyed: true, visible: false, interaction: 0, handoffPending: false }), false);
});

test('selectHiddenWindowsToEvict 按 LRU 回收超预算窗口且绝不回收活跃/人工接管/可见窗口', () => {
  const candidates = [
    { item: 'oldest-idle', destroyed: false, visible: false, interaction: 0, handoffPending: false, lastActiveAt: 100, memoryMb: 80 },
    { item: 'active-op', destroyed: false, visible: false, interaction: 1, handoffPending: false, lastActiveAt: 50, memoryMb: 120 },
    { item: 'handoff', destroyed: false, visible: false, interaction: 0, handoffPending: true, lastActiveAt: 40, memoryMb: 120 },
    { item: 'visible', destroyed: false, visible: true, interaction: 0, handoffPending: false, lastActiveAt: 30, memoryMb: 120 },
    { item: 'second-idle', destroyed: false, visible: false, interaction: 0, handoffPending: false, lastActiveAt: 200, memoryMb: 80 },
    { item: 'third-idle', destroyed: false, visible: false, interaction: 0, handoffPending: false, lastActiveAt: 300, memoryMb: 80 },
    { item: 'fourth-idle', destroyed: false, visible: false, interaction: 0, handoffPending: false, lastActiveAt: 400, memoryMb: 80 },
    { item: 'fifth-idle', destroyed: false, visible: false, interaction: 0, handoffPending: false, lastActiveAt: 500, memoryMb: 80 },
    { item: 'newest-idle', destroyed: false, visible: false, interaction: 0, handoffPending: false, lastActiveAt: 600, memoryMb: 80 },
  ];

  // 数量预算回收 6 个中的最旧 4 个
  const byCount = selectHiddenWindowsToEvict(candidates, { maxHiddenWindows: 2, maxHiddenMemoryMb: 256 });
  assert.deepEqual(byCount, ['oldest-idle', 'second-idle', 'third-idle', 'fourth-idle']);

  // 内存预算回收：剩余 3 个共 240MB 超出 150MB 预算，继续按 LRU 回收直到仅剩 newest-idle (80MB)
  const byMemory = selectHiddenWindowsToEvict(candidates, { maxHiddenWindows: 6, maxHiddenMemoryMb: 150 });
  assert.deepEqual(byMemory, ['oldest-idle', 'second-idle', 'third-idle', 'fourth-idle', 'fifth-idle']);

  // 确保活跃/人工接管/可见窗口从未出现在淘汰名单中
  for (const protectedItem of ['active-op', 'handoff', 'visible']) {
    assert.equal(byCount.includes(protectedItem), false);
    assert.equal(byMemory.includes(protectedItem), false);
  }
});
