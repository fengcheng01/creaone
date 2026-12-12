import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../src/storage/db.ts';
import { captureTree, changedFiles, detectGitRepo, GitCheckpoints } from '../src/storage/git-checkpoints.ts';

test('检查点保护 Git index，整轮回滚先检测所有文件，再恢复并清理 ref', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-git-'));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const root = join(home, 'repo');
  mkdirSync(root);
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  const original = join(root, 'original.txt');
  const added = join(root, '新增.txt');
  writeFileSync(original, '已暂存\n');
  git('add', '.');
  writeFileSync(original, '轮前\n');
  const index = readFileSync(join(root, '.git', 'index'));
  const store = new Store(join(home, 'data'));
  try {
    const workspace = store.createWorkspace({ name: '项目', kind: 'coding', rootPath: root });
    const session = store.createSession({ workspaceId: workspace.id });
    const repo = detectGitRepo(workspace.rootPath);
    assert.ok(repo);
    const checkpoints = new GitCheckpoints(store);
    const before = await checkpoints.captureBefore(session.id, 'turn-id', 'codex', repo);
    writeFileSync(original, '轮后\n');
    writeFileSync(added, '新增\n');
    const checkpoint = await checkpoints.captureAfter(before);
    assert.equal(checkpoint.files.length, 2);
    assert.equal(checkpoint.files.find(file => file.filePath === '新增.txt').isNew, true);
    assert.deepEqual(readFileSync(join(root, '.git', 'index')), index);
    writeFileSync(added, '外部修改\n');
    await assert.rejects(checkpoints.revertTurn(session.id, 'turn-id', false), { code: 40901 });
    assert.equal(readFileSync(original, 'utf8'), '轮后\n');
    assert.equal((await checkpoints.revertFile(checkpoint.id, 'original.txt', false)).filePath, 'original.txt');
    assert.equal(readFileSync(original, 'utf8').replace(/\r\n/gu, '\n'), '轮前\n');
    assert.deepEqual((await checkpoints.revertTurn(session.id, 'turn-id', true)).revertedFiles, ['新增.txt']);
    assert.equal(existsSync(added), false);
    assert.deepEqual(readFileSync(join(root, '.git', 'index')), index);
    assert.equal(store.gitCheckpoints(session.id)[0].reverted, true);
    await checkpoints.cleanupSession(session.id);
    assert.equal(git('for-each-ref', 'refs/creaone/checkpoints'), '');
  } finally {
    store.close();
  }
});

test('改动文件的差异预览按总耗时封顶，超出预算的文件保留增删统计并注明预览已省略', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-git-preview-'));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const root = join(home, 'repo');
  mkdirSync(root);
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  for (const name of ['a.txt', 'b.txt', 'c.txt']) writeFileSync(join(root, name), name + ' 1\n');
  const before = await captureTree(root, root, { fromCurrentIndex: true });
  for (const name of ['a.txt', 'b.txt', 'c.txt']) writeFileSync(join(root, name), name + ' 2\n');
  const after = await captureTree(root, root, { fromCurrentIndex: true });

  const full = await changedFiles(root, before, after);
  assert.deepEqual(full.map(file => [file.filePath, file.additions, file.deletions, file.diffText.includes('@@')]),
    [['a.txt', 1, 1, true], ['b.txt', 1, 1, true], ['c.txt', 1, 1, true]]);
  // 预算为 0：第一个文件的预览照常获取，其后的文件不再逐个执行 git diff。
  const capped = await changedFiles(root, before, after, undefined, { previewBudgetMs: 0 });
  assert.deepEqual(capped.map(file => [file.filePath, file.additions, file.deletions, file.diffText]), [
    ['a.txt', 1, 1, full[0].diffText],
    ['b.txt', 1, 1, '变更文件较多，已省略差异预览'],
    ['c.txt', 1, 1, '变更文件较多，已省略差异预览'],
  ]);
});

test('临时索引仍会复核时间相同的等长文件改写', async t => {
  const root = mkdtempSync(join(tmpdir(), 'creaone-index-time-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'core.trustctime', 'false');
  git('config', 'core.checkStat', 'minimal');
  const path = join(root, 'a.txt');
  const time = Math.floor(Date.now() / 1000) - 60;
  writeFileSync(path, 'old');
  utimesSync(path, time, time);
  git('add', 'a.txt');
  const before = git('write-tree');
  const index = join(root, '.git', 'index');
  utimesSync(index, time, time);
  writeFileSync(path, 'new');
  utimesSync(path, time, time);
  const after = await captureTree(root, root, { fromCurrentIndex: true });
  assert.notEqual(after, before);
  assert.equal(git('show', after + ':a.txt'), 'new');
  assert.equal(git('show', ':a.txt'), 'old');
});
