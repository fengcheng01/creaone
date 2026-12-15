import assert from 'node:assert/strict';
import test from 'node:test';
import {
  directoryFilterKey,
  directoryMovePreview,
  directoryOptions,
  normalizeFilePath,
  parentDirectory,
} from '../src/utils/fileCatalog.ts';

test('规范化跨平台路径并按父目录生成筛选键', () => {
  assert.equal(normalizeFilePath('./docs//guide\\index.md'), 'docs/guide/index.md');
  assert.equal(parentDirectory('docs/report.md'), 'docs');
  assert.equal(parentDirectory('docs\\guide\\index.md'), 'docs/guide');
  assert.equal(parentDirectory('root.txt'), '');
  assert.equal(parentDirectory('/root.txt'), '');
  assert.equal(parentDirectory('C:\\项目\\输出\\报告.docx'), 'C:/项目/输出');
  assert.equal(directoryFilterKey(''), 'root');
  assert.equal(directoryFilterKey('docs/guide'), 'dir:docs/guide');
});

test('原目录选项按目录聚合计数并把根目录放在末尾', () => {
  assert.deepEqual(directoryOptions([
    'b/only.txt',
    'a/one.txt',
    'root.txt',
    'a/two.txt',
    '/absolute.txt',
  ]), [
    { key: 'dir:a', path: 'a', count: 2 },
    { key: 'dir:b', path: 'b', count: 1 },
    { key: 'root', path: '', count: 2 },
  ]);
  assert.deepEqual(directoryOptions([]), []);
});

test('目录映射只归组一对一且无冲突的同源同目标目录文件', () => {
  const choice = (destination, plan, conflict) => plan
    ? { destination, plan }
    : { destination, conflict };
  const preview = directoryMovePreview([
    { path: 'old/a.txt', choices: [choice('moved/a.txt', 'plan-a')] },
    { path: 'old/b.txt', choices: [choice('moved/b.txt', 'plan-b')] },
    { path: 'single/c.txt', choices: [choice('elsewhere/c.txt', 'plan-c')] },
    { path: 'old/multi.txt', choices: [
      choice('moved/multi-1.txt', 'plan-m1'),
      choice('moved/multi-2.txt', 'plan-m2'),
    ] },
    { path: 'old/blocked.txt', choices: [choice('moved/blocked.txt', undefined, '已有关联')] },
    { path: 'missing/d.txt', choices: [] },
  ]);

  assert.equal(preview.groups.length, 1);
  assert.equal(preview.groups[0].sourceDirectory, 'old');
  assert.equal(preview.groups[0].destinationDirectory, 'moved');
  assert.deepEqual(preview.groups[0].moves, [
    { path: 'old/a.txt', destination: 'moved/a.txt', plan: 'plan-a' },
    { path: 'old/b.txt', destination: 'moved/b.txt', plan: 'plan-b' },
  ]);
  assert.equal(preview.mappedCount, 2);
  assert.equal(preview.manualCount, 4);
});

test('目录映射排除重复目标、分散目标和跨平台目录归组', () => {
  const row = (path, destination) => ({ path, choices: [{ destination, plan: 'plan' }] });

  const duplicate = directoryMovePreview([
    row('old/a.txt', 'moved/same.txt'),
    row('old/b.txt', 'moved/same.txt'),
  ]);
  assert.deepEqual(duplicate, { groups: [], mappedCount: 0, manualCount: 2 });

  const scattered = directoryMovePreview([
    row('old/a.txt', 'left/a.txt'),
    row('old/b.txt', 'right/b.txt'),
  ]);
  assert.deepEqual(scattered, { groups: [], mappedCount: 0, manualCount: 2 });

  const windows = directoryMovePreview([
    row('C:\\old\\a.txt', 'D:\\new\\a.txt'),
    row('C:\\old\\b.txt', 'D:\\new\\b.txt'),
  ]);
  assert.equal(windows.groups.length, 1);
  assert.equal(windows.groups[0].sourceDirectory, 'C:/old');
  assert.equal(windows.groups[0].destinationDirectory, 'D:/new');
  assert.equal(windows.mappedCount, 2);
  assert.equal(windows.manualCount, 0);
});
