import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileConflictConfirmation } from '../src/storage/file-conflict-preview.ts';

test('独立工作树取当前文件而不更改 index，合并冲突需确认', async t => {
  const { GitWorktrees } = await import('../src/storage/git-worktrees.ts');
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-worktrees-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'repo');
  mkdirSync(root);
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  writeFileSync(join(root, 'a.txt'), '暂存');
  writeFileSync(join(root, 'b.txt'), 'B 基线');
  writeFileSync(join(root, '.gitignore'), 'tracked.txt\nignored.txt\n');
  writeFileSync(join(root, 'tracked.txt'), '已暂存的忽略文件');
  writeFileSync(join(root, 'ignored.txt'), '未暂存的忽略文件');
  git('add', '.');
  git('add', '-f', 'tracked.txt');
  const index = readFileSync(join(root, '.git', 'index'));
  writeFileSync(join(root, 'a.txt'), '当前');
  writeFileSync(join(root, 'tracked.txt'), '工作区最新内容');
  const trees = new GitWorktrees(join(home, 'data'));
  const { worktreePath, worktreeBranch, baseTree } = await trees.createWorktree(root, 'session', '123456789');
  assert.equal(readFileSync(join(worktreePath, 'a.txt'), 'utf8'), '当前');
  assert.equal(readFileSync(join(worktreePath, 'tracked.txt'), 'utf8'), '工作区最新内容');
  assert.equal(existsSync(join(worktreePath, 'ignored.txt')), false);
  writeFileSync(join(worktreePath, 'a.txt'), '工作树');
  writeFileSync(join(worktreePath, 'b.txt'), '工作树 B');
  assert.deepEqual((await trees.diffWorktree(worktreePath, baseTree)).map(file => file.filePath), ['a.txt', 'b.txt']);
  writeFileSync(join(worktreePath, 'a.txt'), '验收后篡改');
  await assert.rejects(trees.mergeWorktree(root, worktreePath, baseTree, true), { code: 40001 });
  writeFileSync(join(worktreePath, 'a.txt'), '工作树');
  writeFileSync(join(root, 'a.txt'), '主工作区');
  writeFileSync(join(root, 'b.txt'), '主工作区 B');
  let preview;
  await assert.rejects(trees.mergeWorktree(root, worktreePath, baseTree, false), error => {
    assert.equal(error.code, 40901);
    assert.equal(error.data.kind, 'worktree_merge');
    assert.equal(error.data.currentLabel, '主工作区当前内容');
    assert.equal(error.data.incomingLabel, 'Worktree 待合入内容');
    assert.deepEqual(error.data.files.map(file => file.filePath), ['a.txt', 'b.txt']);
    const [a, b] = error.data.files;
    assert.equal(a.current.textPreview, '主工作区');
    assert.equal(a.incoming.textPreview, '工作树');
    assert.match(a.diffText, /-主工作区/u);
    assert.match(a.diffText, /\+工作树/u);
    assert.equal(b.current.textPreview, '主工作区 B');
    assert.equal(b.incoming.textPreview, '工作树 B');
    preview = error.data.files;
    return true;
  });
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), '主工作区');
  assert.equal(readFileSync(join(root, 'b.txt'), 'utf8'), '主工作区 B');
  const confirmation = fileConflictConfirmation(preview);
  await assert.rejects(trees.mergeWorktree(root, worktreePath, baseTree, true), { code: 40901 });
  writeFileSync(join(root, 'a.txt'), '确认预览后再次修改');
  await assert.rejects(trees.mergeWorktree(root, worktreePath, baseTree, true, { confirmation }), error => {
    assert.equal(error.code, 40901);
    assert.deepEqual(error.data.files.map(file => file.filePath), ['a.txt', 'b.txt']);
    assert.equal(error.data.files[0].current.textPreview, '确认预览后再次修改');
    assert.notEqual(error.data.files[0].current.sha256, preview[0].current.sha256);
    return true;
  });
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), '确认预览后再次修改');
  assert.equal(readFileSync(join(root, 'b.txt'), 'utf8'), '主工作区 B');
  let fresh;
  await assert.rejects(trees.mergeWorktree(root, worktreePath, baseTree, false), error => {
    fresh = error.data.files;
    return true;
  });
  assert.deepEqual(
    await trees.mergeWorktree(root, worktreePath, baseTree, true, {
      confirmation: fileConflictConfirmation(fresh),
    }),
    ['a.txt', 'b.txt'],
  );
  assert.equal(existsSync(worktreePath), false);
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), '工作树');
  assert.equal(readFileSync(join(root, 'b.txt'), 'utf8'), '工作树 B');
  assert.deepEqual(readFileSync(join(root, '.git', 'index')), index);
  assert.equal(git('branch', '--list', worktreeBranch), '');
});

test('主工作区丢失时从工作树指针清理独立 Git 目录中的登记和引用', async t => {
  const { GitWorktrees } = await import('../src/storage/git-worktrees.ts');
  const { detectGitRepo } = await import('../src/storage/git-checkpoints.ts');
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-worktree-pointer-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'repo');
  const common = join(home, 'git-data');
  mkdirSync(root);
  const git = (...args) => execFileSync('git', ['--git-dir', common, ...args], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', root, 'init', '-q', '--separate-git-dir', common]);
  writeFileSync(join(root, 'a.txt'), '原始内容');
  const trees = new GitWorktrees(join(home, 'data'));
  const { worktreePath, worktreeBranch, baseTree } = await trees.createWorktree(detectGitRepo(root), 'session', '123456789');
  writeFileSync(join(worktreePath, 'a.txt'), '修改内容');
  await trees.diffWorktree(worktreePath, baseTree);
  assert.match(git('show-ref'), /refs\/creaone\/worktrees\/session\/123456789\/ready/u);
  renameSync(root, join(home, 'removed'));
  assert.equal(detectGitRepo(root), null);
  await trees.removeWorktree(root, worktreePath, worktreeBranch);
  assert.equal(existsSync(worktreePath), false);
  assert.equal(git('branch', '--list', worktreeBranch), '');
  assert.equal(git('for-each-ref', 'refs/creaone/worktrees'), '');
  assert.equal(git('worktree', 'list', '--porcelain').includes('123456789'), false);
});

test('主工作区被另一个 Git 仓库替换时仅清理工作树所属仓库', async t => {
  const { GitWorktrees } = await import('../src/storage/git-worktrees.ts');
  const { detectGitRepo } = await import('../src/storage/git-checkpoints.ts');
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-worktree-owner-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'repo');
  const common = join(home, 'git-data');
  mkdirSync(root);
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '--separate-git-dir', common);
  const trees = new GitWorktrees(join(home, 'data'));
  const { worktreePath, worktreeBranch } = await trees.createWorktree(detectGitRepo(root), 'session', '123456789');
  renameSync(root, join(home, 'removed'));
  mkdirSync(root);
  git('init', '-q');
  git('-c', 'core.hooksPath=.git/hooks', '-c', 'commit.gpgSign=false', '-c', 'user.name=CreaOne',
    '-c', 'user.email=test@creaone.local', 'commit', '-q', '--allow-empty', '-m', '新仓库');
  git('branch', worktreeBranch);
  await trees.removeWorktree(detectGitRepo(root), worktreePath, worktreeBranch);
  assert.equal(existsSync(worktreePath), false);
  assert.equal(git('branch', '--list', worktreeBranch), worktreeBranch);
  assert.equal(execFileSync('git', ['--git-dir', common, 'branch', '--list', worktreeBranch], { encoding: 'utf8' }).trim(), '');
});

test('A-4：任务分支仍被其他工作树检出时拒绝静默返回 cleaned 并保留专属引用', async t => {
  const { GitWorktrees } = await import('../src/storage/git-worktrees.ts');
  const { detectGitRepo } = await import('../src/storage/git-checkpoints.ts');
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-wt-checkedout-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'repo');
  const otherWt = join(home, 'other-wt');
  mkdirSync(root);
  const g = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  g('init', '-q');
  writeFileSync(join(root, 'a.txt'), '基线');
  g('add', 'a.txt');
  g('-c', 'core.hooksPath=.git/hooks', '-c', 'commit.gpgSign=false', '-c', 'user.name=CreaOne',
    '-c', 'user.email=test@creaone.local', 'commit', '-q', '-m', 'init');
  const trees = new GitWorktrees(join(home, 'data'));
  const { worktreePath, worktreeBranch } = await trees.createWorktree(detectGitRepo(root), 'session', 'branch999');
  // 模拟分支在别处仍被检出
  g('worktree', 'add', '--detach', otherWt, 'HEAD');
  execFileSync('git', ['-C', otherWt, 'checkout', '--ignore-other-worktrees', worktreeBranch], { stdio: 'ignore' });
  await assert.rejects(
    () => trees.removeWorktree(detectGitRepo(root), worktreePath, worktreeBranch),
    err => err?.code === 40901 && /其他工作树检出/u.test(err.message),
  );
  // 基线引用必须保留供后续重试
  assert.ok(g('for-each-ref', 'refs/creaone/worktree-bases'));
});
