import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../src/storage/db.ts';
import { detectGitRepo, GitCheckpoints } from '../src/storage/git-checkpoints.ts';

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
