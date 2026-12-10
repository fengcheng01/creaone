import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { appendCrashLog } from '../electron/crash-log.ts';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'creaone-crash-log-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

const entries = file => readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));

test('崩溃日志按 JSON Lines 追加并自动创建目录', t => {
  const directory = join(fixture(t), 'userData', 'logs');
  appendCrashLog(directory, { event: 'unresponsive', windowId: 1 });
  appendCrashLog(directory, { event: 'render-process-gone', reason: 'clean-exit' });
  assert.deepEqual(entries(join(directory, 'main-crash.log')),
    [{ event: 'unresponsive', windowId: 1 }, { event: 'render-process-gone', reason: 'clean-exit' }]);
  assert.deepEqual(readdirSync(directory), ['main-crash.log']);
});

test('超过大小阈值时轮转，且始终只保留当前与上一份', t => {
  const directory = join(fixture(t), 'logs');
  for (let round = 1; round <= 3; round++) {
    // 每轮先写一条超限记录，使下一条写入触发轮转。
    appendCrashLog(directory, { event: 'oversized', round, padding: 'x'.repeat(2048) }, 1024);
    appendCrashLog(directory, { event: 'after-rotate', round }, 1024);
  }
  assert.deepEqual(readdirSync(directory).sort(), ['main-crash.log', 'main-crash.prev.log']);
  assert.deepEqual(entries(join(directory, 'main-crash.log')), [{ event: 'after-rotate', round: 3 }]);
  // 上一份只保留最近一次轮转掉的内容，更早的已被覆盖。
  assert.deepEqual(entries(join(directory, 'main-crash.prev.log')).map(({ event, round }) => [event, round]),
    [['after-rotate', 2], ['oversized', 3]]);
});

test('轮转失败时继续追加，事件不丢失', t => {
  const directory = join(fixture(t), 'logs');
  appendCrashLog(directory, { event: 'first', padding: 'x'.repeat(2048) }, 1024);
  mkdirSync(join(directory, 'main-crash.prev.log'));
  assert.doesNotThrow(() => appendCrashLog(directory, { event: 'second' }, 1024));
  assert.deepEqual(entries(join(directory, 'main-crash.log')).map(entry => entry.event), ['first', 'second']);
});

test('日志路径不可写时静默忽略，不影响主进程', t => {
  const blocking = join(fixture(t), 'not-a-directory');
  writeFileSync(blocking, '占位文件');
  assert.doesNotThrow(() => appendCrashLog(join(blocking, 'logs'), { event: 'bootstrap' }));
});
