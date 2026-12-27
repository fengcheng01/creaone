import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  readWindowPreference, saveWindowAppearance, syncWindowAppearance, normalizeWorkbenchTheme,
  workbenchBackgroundColor,
} from '../electron/window-appearance.ts';

import {
  createWorkbenchRestoreController,
  normalizeWinRestoreMode,
} from '../electron/window-restore.ts';
import { WorkbenchVisibilityTracker } from '../renderer/src/utils/workbenchVisibilityTracker.ts';
import { createResumeRefreshCoalescer } from '../renderer/src/utils/resumeCoalescer.ts';

test('工作台窗口背景跟随主题并使用不透明的界面底色', () => {
  assert.equal(normalizeWorkbenchTheme('dark'), 'dark');
  assert.equal(normalizeWorkbenchTheme('light'), 'light');
  assert.equal(normalizeWorkbenchTheme('unexpected'), 'light');
  assert.equal(workbenchBackgroundColor('light'), '#f5f5f5');
  assert.equal(workbenchBackgroundColor('dark'), '#101010');
});

test('创建窗口前读取启动主题，系统模式按当前系统解析，兼容旧消息和损坏配置', t => {
  const dir = mkdtempSync(join(tmpdir(), 'appearance-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const native = { themeSource: 'light', shouldUseDarkColors: true };
  assert.equal(readWindowPreference(dir), 'system');
  const current = syncWindowAppearance({ preference: 'system', resolved: 'light' }, native);
  assert.deepEqual(current, { themePreference: 'system', resolvedTheme: 'dark' });
  assert.equal(native.themeSource, 'system');
  saveWindowAppearance(dir, current);
  native.shouldUseDarkColors = false;
  assert.equal(syncWindowAppearance(readWindowPreference(dir), native).resolvedTheme, 'light');
  saveWindowAppearance(dir, syncWindowAppearance('dark', native));
  const restored = syncWindowAppearance(readWindowPreference(dir), native);
  assert.equal(native.themeSource, 'dark');
  assert.equal(workbenchBackgroundColor(restored.resolvedTheme), '#101010');
  writeFileSync(join(dir, 'window-appearance.json'), '{');
  assert.equal(readWindowPreference(dir), 'system');
  const main = readFileSync(new URL('../electron/main.ts', import.meta.url), 'utf8');
  assert.match(main, /syncWindowAppearance\(readWindowPreference[\s\S]*?new BrowserWindow\(\{/u);
});

test('Windows 恢复最小化窗口时按对照模式管理节流与重绘，并同步主窗口底色', () => {
  const main = readFileSync(new URL('../electron/main.ts', import.meta.url), 'utf8');
  assert.match(main, /backgroundColor: workbenchBackgroundColor\(workbenchTheme\)/u);
  assert.match(main, /restoreController\.onRestore\(\)/u);
  assert.match(main, /windowRestoreController\?\.onHideToTray\(\)/u);
  assert.match(main, /windowRestoreController\?\.onBeforeShowFromTray\(\)/u);
  assert.match(main, /ipcMain\.handle\('creaone:window-theme'[\s\S]*window!\.setBackgroundColor\(workbenchBackgroundColor\(workbenchTheme\)\)/u);
  assert.equal(normalizeWinRestoreMode(undefined), 'a0');
  assert.equal(normalizeWinRestoreMode('a0'), 'a0');
  assert.equal(normalizeWinRestoreMode('a1'), 'a1');
  assert.equal(normalizeWinRestoreMode('a2'), 'a2');
  assert.equal(normalizeWinRestoreMode('a3'), 'a3');
  assert.equal(normalizeWinRestoreMode('invalid'), 'a0');
});

test('A1 模式仅在托盘隐藏时恢复后台节流，普通最小化保持不节流并保留延后重绘（严格单变量）', () => {
  const throttlingChanges = [];
  const states = [];
  const scheduled = [];
  let canceled = 0;
  let invalidates = 0;
  const controller = createWorkbenchRestoreController({
    platform: 'win32',
    mode: 'a1',
    windowId: 7,
    setBackgroundThrottling: allowed => throttlingChanges.push(allowed),
    invalidate: () => { invalidates += 1; },
    isDestroyed: () => false,
    onStateChange: snapshot => states.push(snapshot),
    scheduleImmediate: fn => {
      scheduled.push(fn);
      return scheduled.length;
    },
    cancelImmediate: () => { canceled += 1; },
  });
  assert.equal(controller.initialBackgroundThrottling(), false);

  controller.onMinimize();
  assert.equal(controller.snapshot().state, 'minimized');
  assert.deepEqual(throttlingChanges, []);

  controller.onRestore();
  assert.equal(controller.snapshot().state, 'visible');
  assert.equal(controller.snapshot().restoreSeq, 1);
  // 单变量：a1 与 a0 一致，仍走延后重绘，不混入同步 invalidate 改动。
  assert.equal(invalidates, 0);
  assert.equal(scheduled.length, 1);
  scheduled.shift()();
  assert.equal(invalidates, 1);

  controller.onHideToTray();
  assert.equal(controller.snapshot().state, 'tray');
  assert.deepEqual(throttlingChanges, [true]);

  controller.onBeforeShowFromTray();
  controller.onShow();
  assert.equal(controller.snapshot().state, 'visible');
  assert.deepEqual(throttlingChanges, [true, false]);

  // 重复还原每次都递增 restoreSeq，进托盘时会取消未执行的延后重绘。
  controller.onRestore();
  assert.equal(controller.snapshot().restoreSeq, 2);
  assert.equal(scheduled.length, 1);
  controller.onHideToTray();
  assert.equal(canceled, 1);
  assert.equal(invalidates, 1);
  assert.ok(states.every((item, idx) => idx === 0 || item.seq > states[idx - 1].seq));
});

test('A2 模式保持默认后台节流，仅在 restore 时同步请求重绘一次', () => {
  const scheduled = [];
  let invalidates = 0;
  const controller = createWorkbenchRestoreController({
    platform: 'win32',
    mode: 'a2',
    windowId: 8,
    setBackgroundThrottling: () => { throw new Error('a2 不应切换后台节流'); },
    invalidate: () => { invalidates += 1; },
    isDestroyed: () => false,
    onStateChange: () => {},
    scheduleImmediate: fn => {
      scheduled.push(fn);
      return scheduled.length;
    },
    cancelImmediate: () => {},
  });
  assert.equal(controller.initialBackgroundThrottling(), true);
  controller.onMinimize();
  controller.onRestore();
  assert.equal(scheduled.length, 0);
  assert.equal(invalidates, 1);
});

test('A0 延后重绘在销毁或进托盘时被取消，迟到回调与销毁后事件均不触发操作', () => {
  const scheduled = [];
  let canceled = 0;
  let invalidates = 0;
  let alive = true;
  const controller = createWorkbenchRestoreController({
    platform: 'win32',
    mode: 'a0',
    windowId: 9,
    setBackgroundThrottling: () => {},
    invalidate: () => { invalidates += 1; },
    isDestroyed: () => !alive,
    onStateChange: () => {},
    scheduleImmediate: fn => {
      scheduled.push(fn);
      return scheduled.length;
    },
    cancelImmediate: () => { canceled += 1; },
  });
  assert.equal(controller.initialBackgroundThrottling(), true);

  controller.onMinimize();
  controller.onRestore();
  assert.equal(invalidates, 0);
  assert.equal(scheduled.length, 1);

  // 销毁取消待执行回调；即便回调迟到执行也不应调用 invalidate。
  controller.onDestroy();
  alive = false;
  assert.equal(canceled, 1);
  scheduled[0]();
  assert.equal(invalidates, 0);
  controller.onRestore();
  assert.equal(invalidates, 0);
});

test('A3 不额外强制重绘，macOS/Linux 保持默认节流且不调用 invalidate', () => {
  let invalidates = 0;
  const a3 = createWorkbenchRestoreController({
    platform: 'win32',
    mode: 'a3',
    windowId: 11,
    setBackgroundThrottling: () => {},
    invalidate: () => { invalidates += 1; },
    isDestroyed: () => false,
    onStateChange: () => {},
  });
  a3.onMinimize();
  a3.onRestore();
  assert.equal(a3.initialBackgroundThrottling(), true);
  assert.equal(invalidates, 0);

  const mac = createWorkbenchRestoreController({
    platform: 'darwin',
    mode: 'a1',
    windowId: 12,
    setBackgroundThrottling: () => { throw new Error('macOS 不应切换后台节流'); },
    invalidate: () => { invalidates += 1; },
    isDestroyed: () => false,
    onStateChange: () => {},
  });
  assert.equal(mac.initialBackgroundThrottling(), true);
  mac.onMinimize();
  mac.onRestore();
  mac.onHideToTray();
  assert.equal(invalidates, 0);
});

test('可见性追踪器丢弃同窗口过期回包，恢复刷新合并同轮信号并保留失焦再聚焦', () => {
  const tracker = new WorkbenchVisibilityTracker();
  assert.equal(tracker.accept({ windowId: 1, state: 'minimized', seq: 3, restoreSeq: 0 }), true);
  assert.equal(tracker.accept({ windowId: 1, state: 'visible', seq: 2, restoreSeq: 0 }), false);
  assert.equal(tracker.getState(), 'minimized');
  assert.equal(tracker.accept({ windowId: 2, state: 'visible', seq: 1, restoreSeq: 0 }), true);
  assert.equal(tracker.getState(), 'visible');

  let clock = 1000;
  const immediate = [];
  const deferred = [];
  const timers = [];
  const coalescer = createResumeRefreshCoalescer({
    mergeWindowMs: 250,
    deferredDelayMs: 300,
    now: () => clock,
    schedule: fn => { timers.push(fn); return timers.length; },
    cancel: () => {},
    onImmediate: sid => immediate.push(sid),
    onDeferred: sid => deferred.push(sid),
  });
  assert.equal(coalescer.trigger('s1', 'host', 5), true);
  clock += 50;
  assert.equal(coalescer.trigger('s1', 'visibility', 5), false);
  assert.equal(coalescer.trigger('s1', 'focus', 5), false);
  assert.deepEqual(immediate, ['s1']);
  timers.at(-1)();
  assert.deepEqual(deferred, ['s1']);

  // 失焦再聚焦（无相同 windowSeq）或超出合并窗后仍正常触发刷新。
  clock += 50;
  assert.equal(coalescer.trigger('s1', 'focus'), true);
  clock += 400;
  assert.equal(coalescer.trigger('s1', 'visibility', 6), true);
  assert.equal(immediate.length, 3);
  coalescer.dispose();
});

test('可见性订阅先订阅后取初值并在最小化/托盘落盘草稿，轮询组件改为读取宿主可见性', () => {
  const visibility = readFileSync(new URL('../renderer/src/stores/workbenchVisibility.ts', import.meta.url), 'utf8');
  const taskCenter = readFileSync(new URL('../renderer/src/components/TaskCenter.tsx', import.meta.url), 'utf8');
  const dagOverlay = readFileSync(new URL('../renderer/src/components/studio/DagStudioOverlay.tsx', import.meta.url), 'utf8');

  const subAt = visibility.indexOf('host.onWorkbenchWindowState(applySnapshot)');
  const getAt = visibility.indexOf('host.getWorkbenchWindowState()');
  assert.ok(subAt > 0 && getAt > subAt, '必须先订阅再查询初值');
  assert.match(visibility, /\(nextState === "minimized" \|\| nextState === "tray"\)[\s\S]{0,80}composerTextStore\.flush\(\)/u);
  assert.match(taskCenter, /useWorkbenchWindowState\(\)/u);
  assert.match(dagOverlay, /!isWorkbenchVisible\(\)/u);
});
