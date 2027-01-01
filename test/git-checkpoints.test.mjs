import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { Store } from '../src/storage/db.ts';
import {
  captureTree, changedFiles, detectGitRepo, detectGitRepoAsync, detectGitRepoStrictAsync,
  GitCheckpoints, resolveGitRepoProbe,
} from '../src/storage/git-checkpoints.ts';
import { fileConflictConfirmation } from '../src/storage/file-conflict-preview.ts';

test('只读仓库定位在目录和 Git 标记变化后重新探测，失败结果不缓存', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-git-detect-cache-'));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const parent = join(home, 'repo');
  const child = join(parent, 'sub');
  const canonical = value => realpathSync.native(value);
  mkdirSync(child, { recursive: true });
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  git(parent, 'init', '-q');

  assert.equal(await detectGitRepoAsync(child), canonical(parent));
  renameSync(join(parent, '.git'), join(parent, '.git-disabled'));
  git(child, 'init', '-q');
  assert.equal(await detectGitRepoAsync(child), canonical(child));

  renameSync(join(child, '.git'), join(child, '.git-disabled'));
  assert.equal(await detectGitRepoAsync(child), null);
  renameSync(join(child, '.git-disabled'), join(child, '.git'));
  assert.equal(await detectGitRepoAsync(child), canonical(child));

  const simple = join(home, 'simple');
  const moved = join(home, 'moved');
  mkdirSync(simple);
  git(simple, 'init', '-q');
  assert.equal(await detectGitRepoAsync(simple), canonical(simple));
  renameSync(simple, moved);
  assert.equal(await detectGitRepoAsync(simple), null);
  assert.equal(await detectGitRepoAsync(moved), canonical(moved));
});

test('中间目录新建仓库后只读探针不再命中已缓存的外层仓库', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-git-nested-'));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const canonical = value => realpathSync.native(value);
  const gitAt = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const outer = join(home, 'outer');
  const mid = join(outer, 'mid');
  const leaf = join(mid, 'leaf');
  mkdirSync(leaf, { recursive: true });
  gitAt(outer, 'init', '-q');

  // 首次探测命中外层仓库并写入缓存。
  assert.equal(await detectGitRepoAsync(leaf), canonical(outer));
  // 在中间目录新建独立仓库：外层 `.git` 未动，但最近仓库已变为 mid。
  gitAt(mid, 'init', '-q');
  assert.equal(await detectGitRepoAsync(leaf), canonical(mid));
  // 移除中间仓库后应重新回到外层仓库。
  renameSync(join(mid, '.git'), join(mid, '.git-disabled'));
  assert.equal(await detectGitRepoAsync(leaf), canonical(outer));
});

test('同一目录的并发只读仓库探测共用一次 Git 子进程', { skip: process.platform === 'win32' }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-git-detect-coalesce-'));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const root = join(home, 'repo');
  const bin = join(home, 'bin');
  const log = join(home, 'git.log');
  mkdirSync(root);
  mkdirSync(bin);
  const canonicalRoot = realpathSync.native(root);
  execFileSync('git', ['-C', root, 'init', '-q']);
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const wrapper = join(bin, 'git');
  writeFileSync(wrapper, `#!/bin/sh\nprintf 'call\\n' >> "$CREAONE_TEST_GIT_LOG"\nexec '${realGit}' "$@"\n`);
  chmodSync(wrapper, 0o755);
  writeFileSync(log, '');
  const moduleUrl = pathToFileURL(join(process.cwd(), 'src/storage/git-checkpoints.ts')).href;
  const script = `
    import { readFileSync } from "node:fs";
    const { detectGitRepoAsync, invalidateGitRepoMetadata } = await import(${JSON.stringify(moduleUrl)});
    const count = () => readFileSync(process.env.CREAONE_TEST_GIT_LOG, "utf8").split("\\n").filter(Boolean).length;
    // 同代次并发共用一次探测
    const values = await Promise.all(Array.from({ length: 8 }, () => detectGitRepoAsync(process.env.TEST_REPO)));
    const afterCoalesce = count();
    // 完成后不跨请求复用完成结果，下一次调用重新探测
    const second = await detectGitRepoAsync(process.env.TEST_REPO);
    const afterSecond = count();
    // 失效后新调用不接上旧代次在途探测
    const stale = detectGitRepoAsync(process.env.TEST_REPO);
    invalidateGitRepoMetadata(process.env.TEST_REPO);
    const fresh = detectGitRepoAsync(process.env.TEST_REPO);
    await Promise.all([stale, fresh]);
    const afterInvalidate = count();
    process.stdout.write(JSON.stringify({ values, second, afterCoalesce, afterSecond, afterInvalidate }));
  `;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: bin + delimiter + (process.env.PATH ?? ''),
      CREAONE_TEST_GIT_LOG: log,
      TEST_REPO: root,
    },
  });
  assert.deepEqual(JSON.parse(output), {
    values: Array(8).fill(canonicalRoot),
    second: canonicalRoot,
    afterCoalesce: 1,
    afterSecond: 2,
    afterInvalidate: 4,
  });
});

test('写入路径的仓库探测超时与异常必须显式失败，不能伪装成非 Git 工作区', async t => {
  const root = mkdtempSync(join(tmpdir(), 'creaone-git-probe-strict-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const canonical = realpathSync.native(root);

  assert.equal(resolveGitRepoProbe(root, { status: 0, stdout: canonical + '\n', stderr: '' }), canonical);
  assert.equal(resolveGitRepoProbe(root, { status: 128, stdout: '', stderr: 'fatal: not a git repository' }), null);
  assert.throws(
    () => resolveGitRepoProbe(root, {
      status: null, stdout: '', stderr: '',
      error: Object.assign(new Error('probe timeout'), { code: 'ETIMEDOUT', killed: true }),
    }),
    error => error.code === 50001 && /Git 仓库探测失败（操作超时）/u.test(error.message),
  );
  assert.throws(
    () => resolveGitRepoProbe(root, { status: 1, stdout: '', stderr: 'fatal: probe failed' }),
    error => error.code === 50001 && /Git 仓库探测失败（退出码 1）/u.test(error.message),
  );
  assert.throws(
    () => resolveGitRepoProbe(root, { status: 128, stdout: '', stderr: 'fatal: detected dubious ownership' }),
    error => error.code === 50001 && /Git 仓库探测失败（退出码 128）/u.test(error.message),
  );
  assert.equal(await detectGitRepoStrictAsync(root), null);

  await assert.rejects(
    captureTree(join(root, 'missing'), join(root, 'missing'), { fromCurrentIndex: true }),
    error => error.code === 50001 && /Git 检查点操作失败/u.test(error.message),
  );
});

test('resolveGitRepoProbe 跨平台错误文本与状态回归：按 .git 元数据诊断并保留 fail-closed', async t => {
  const base = mkdtempSync(join(tmpdir(), 'creaone-git-probe-xplat-'));
  t.after(() => rmSync(base, { force: true, recursive: true }));

  // 1. 失联 worktree（根目录与子目录）在各种平台 Git stderr（含空/非英文）下均精确识别为失联工作树。
  const detachedWt = join(base, 'detached-wt');
  const detachedSub = join(detachedWt, 'packages', 'app');
  mkdirSync(detachedSub, { recursive: true });
  writeFileSync(join(detachedWt, '.git'), `gitdir: ${join(base, 'missing-main', '.git', 'worktrees', 'wt1')}\n`);
  const crossPlatformStderrs = [
    `fatal: cannot chdir to '${join(base, 'missing-main')}': No such file or directory`,
    `fatal: failed to stat '${join(base, 'missing-main')}': No such file or directory`,
    `fatal: not a git repository: ${join(base, 'missing-main', '.git', 'worktrees', 'wt1')}`,
    '致命错误：无法切换到目录',
    '',
  ];
  for (const target of [detachedWt, detachedSub]) {
    for (const stderr of crossPlatformStderrs) {
      assert.throws(
        () => resolveGitRepoProbe(target, { status: 128, stdout: '', stderr }),
        error => error.code === 50001 && /失联的 Git 工作树/u.test(error.message),
      );
    }
  }

  // 2. gitdir 存在但 commondir 失效的工作树同样精确诊断为失联工作树。
  const brokenCommonWt = join(base, 'broken-common-wt');
  const orphanAdmin = join(base, 'orphan-admin');
  mkdirSync(brokenCommonWt, { recursive: true });
  mkdirSync(orphanAdmin, { recursive: true });
  writeFileSync(join(orphanAdmin, 'commondir'), '../nonexistent-common\n');
  writeFileSync(join(brokenCommonWt, '.git'), `gitdir: ${orphanAdmin}\n`);
  assert.throws(
    () => resolveGitRepoProbe(brokenCommonWt, { status: 128, stdout: '', stderr: '' }),
    error => error.code === 50001 && /失联的 Git 工作树/u.test(error.message),
  );

  // 3. 格式无效的 .git 文件与缺少 HEAD 的损坏 .git 目录均 fail-closed 并返回明确损坏诊断。
  const badGitFile = join(base, 'bad-gitfile');
  mkdirSync(badGitFile, { recursive: true });
  writeFileSync(join(badGitFile, '.git'), 'not-a-gitdir-line\n');
  for (const stderr of ['fatal: invalid gitfile format: .git', '']) {
    assert.throws(
      () => resolveGitRepoProbe(badGitFile, { status: 128, stdout: '', stderr }),
      error => error.code === 50001 && /格式无效的 \.git 文件/u.test(error.message),
    );
  }

  const badGitDir = join(base, 'bad-gitdir');
  mkdirSync(join(badGitDir, '.git'), { recursive: true });
  assert.throws(
    () => resolveGitRepoProbe(badGitDir, { status: 128, stdout: '', stderr: 'fatal: not a git repository' }),
    error => error.code === 50001 && /损坏或不完整的 \.git 元数据/u.test(error.message),
  );

  // 4. 完好 Git 仓库遇到 dubious ownership 或 must be run in a work tree 保持 fail-closed（退出码 128），不误判为非 Git 或失联。
  const intactRepo = join(base, 'intact-repo');
  mkdirSync(join(intactRepo, '.git'), { recursive: true });
  writeFileSync(join(intactRepo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  for (const stderr of [
    'fatal: detected dubious ownership in repository',
    'fatal: this operation must be run in a work tree',
  ]) {
    assert.throws(
      () => resolveGitRepoProbe(intactRepo, { status: 128, stdout: '', stderr }),
      error => error.code === 50001 && /Git 仓库探测失败（退出码 128）/u.test(error.message),
    );
  }

  // 5. 普通非 Git 目录：not a git repository 返回 null，未知 128 错误仍 fail-closed。
  const plainDir = join(base, 'plain');
  mkdirSync(plainDir, { recursive: true });
  assert.equal(resolveGitRepoProbe(plainDir, { status: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git' }), null);
  assert.throws(
    () => resolveGitRepoProbe(plainDir, { status: 128, stdout: '', stderr: 'fatal: unexpected error' }),
    error => error.code === 50001 && /Git 仓库探测失败（退出码 128）/u.test(error.message),
  );
});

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
    const checkpoint = await checkpoints.captureAfter(before, repo, [], [
      { filePath: 'original.txt', afterHash: sha256('轮后\n') },
      { filePath: '新增.txt', afterHash: sha256('新增\n') },
    ]);
    assert.equal(checkpoint.files.length, 2);
    assert.equal(checkpoint.files.find(file => file.filePath === '新增.txt').isNew, true);
    assert.ok(checkpoint.files.every(file => file.ownership === 'confirmed'));
    assert.deepEqual(readFileSync(join(root, '.git', 'index')), index);
    writeFileSync(added, '外部修改\n');
    const confirmation = await conflictConfirmation(() => checkpoints.revertTurn(session.id, 'turn-id', false));
    assert.equal(readFileSync(original, 'utf8'), '轮后\n');
    assert.equal((await checkpoints.revertFile(checkpoint.id, 'original.txt', false)).filePath, 'original.txt');
    assert.equal(readFileSync(original, 'utf8').replace(/\r\n/gu, '\n'), '轮前\n');
    assert.deepEqual(
      (await checkpoints.revertTurn(session.id, 'turn-id', true, undefined, confirmation)).revertedFiles,
      ['新增.txt'],
    );
    assert.equal(existsSync(added), false);
    assert.deepEqual(readFileSync(join(root, '.git', 'index')), index);
    assert.equal(store.gitCheckpoints(session.id)[0].reverted, true);
    await checkpoints.cleanupSession(session.id);
    assert.equal(git('for-each-ref', 'refs/creaone/checkpoints'), '');
  } finally {
    store.close();
  }
});

test('整轮检查点一次列出全部冲突，确认绑定指纹且新编辑后必须重新核对', async t => {
  const { root, session, repo, checkpoints } = await checkpointFixture(t, 'creaone-checkpoint-confirmation-');
  const before = await checkpoints.captureBefore(session.id, 'confirmation-turn', 'codex', repo);
  writeFileSync(join(root, 'draft.txt'), 'Agent 修改两份 A\n');
  writeFileSync(join(root, 'second.txt'), 'Agent 修改两份 B\n');
  await checkpoints.captureAfter(before, repo, [], [
    { filePath: 'draft.txt', afterHash: sha256('Agent 修改两份 A\n') },
    { filePath: 'second.txt', afterHash: sha256('Agent 修改两份 B\n') },
  ]);
  writeFileSync(join(root, 'draft.txt'), '用户编辑 A\n');
  writeFileSync(join(root, 'second.txt'), '用户编辑 B\n');

  const stale = await conflictConfirmation(() => checkpoints.revertTurn(session.id, 'confirmation-turn', false));
  assert.deepEqual(stale.files.map(file => file.filePath).sort(), ['draft.txt', 'second.txt']);
  await assert.rejects(checkpoints.revertTurn(session.id, 'confirmation-turn', true), { code: 40901 });
  writeFileSync(join(root, 'draft.txt'), '确认后再次编辑 A\n');
  await assert.rejects(
    checkpoints.revertTurn(session.id, 'confirmation-turn', true, undefined, stale),
    error => {
      assert.equal(error.code, 40901);
      assert.deepEqual(error.data.files.map(file => file.filePath).sort(), ['draft.txt', 'second.txt']);
      assert.equal(error.data.files.find(file => file.filePath === 'draft.txt').current.textPreview,
        '确认后再次编辑 A\n');
      return true;
    },
  );
  assert.equal(readFileSync(join(root, 'draft.txt'), 'utf8'), '确认后再次编辑 A\n');
  assert.equal(readFileSync(join(root, 'second.txt'), 'utf8'), '用户编辑 B\n');

  const fresh = await conflictConfirmation(() => checkpoints.revertTurn(session.id, 'confirmation-turn', false));
  const result = await checkpoints.revertTurn(session.id, 'confirmation-turn', true, undefined, fresh);
  assert.equal(result.reverted, true);
  assert.deepEqual(result.revertedFiles.sort(), ['draft.txt', 'second.txt']);
  assert.equal(readFileSync(join(root, 'draft.txt'), 'utf8'), '原始\n');
  assert.equal(existsSync(join(root, 'second.txt')), false);
});

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

async function conflictConfirmation(action) {
  try {
    await action();
  } catch (error) {
    assert.equal(error?.code, 40901);
    return fileConflictConfirmation(error.data.files);
  }
  assert.fail('操作应先返回冲突预览');
}

function writeEvidence(before, after, mode) {
  return [{
    filePath: 'draft.txt',
    writes: [{
      beforeHash: sha256(before),
      afterHash: sha256(after),
      beforeMode: mode,
      afterMode: mode,
    }],
  }];
}

async function checkpointFixture(t, prefix) {
  const home = mkdtempSync(join(tmpdir(), prefix));
  const root = join(home, 'repo');
  mkdirSync(root);
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  writeFileSync(join(root, 'draft.txt'), '原始\n');
  git('add', '.');
  git('-c', 'user.name=测试', '-c', 'user.email=test@example.com', 'commit', '-qm', '初始');
  const store = new Store(join(home, 'data'));
  t.after(() => {
    store.close();
    rmSync(home, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 });
  });
  const workspace = store.createWorkspace({ name: '项目', kind: 'coding', rootPath: root });
  const session = store.createSession({ workspaceId: workspace.id });
  const repo = detectGitRepo(workspace.rootPath);
  assert.ok(repo);
  return { root, store, session, repo, checkpoints: new GitCheckpoints(store) };
}

test('旧检查点缺少归属证据时默认保留草稿并列出，确认覆盖后才逐文件恢复', async t => {
  const { root, session, repo, checkpoints } = await checkpointFixture(t, 'creaone-legacy-checkpoint-');
  const before = await checkpoints.captureBefore(session.id, 'legacy-turn', 'codex', repo);
  writeFileSync(join(root, 'draft.txt'), '旧版检查点写入\n');
  const checkpoint = await checkpoints.captureAfter(before, repo);
  assert.equal(checkpoint.files[0].ownership, undefined);
  writeFileSync(join(root, 'draft.txt'), '用户后续草稿\n');

  const skipped = await checkpoints.revertTurn(session.id, 'legacy-turn', false);
  assert.equal(skipped.reverted, false);
  assert.equal(skipped.partial, true);
  assert.deepEqual(skipped.skippedFiles, [
    { filePath: 'draft.txt', reason: 'unverified', detail: 'legacy_snapshot_lacks_evidence' },
  ]);
  assert.equal(readFileSync(join(root, 'draft.txt'), 'utf8'), '用户后续草稿\n');

  const forcedTurn = await checkpoints.revertTurn(session.id, 'legacy-turn', true);
  assert.equal(forcedTurn.reverted, false);
  assert.deepEqual(forcedTurn.skippedFiles, [
    { filePath: 'draft.txt', reason: 'unverified', detail: 'legacy_snapshot_lacks_evidence' },
  ]);
  assert.equal(readFileSync(join(root, 'draft.txt'), 'utf8'), '用户后续草稿\n');

  const confirmation = await conflictConfirmation(() => checkpoints.revertFile(checkpoint.id, 'draft.txt', true));
  const one = await checkpoints.revertFile(checkpoint.id, 'draft.txt', true, confirmation);
  assert.deepEqual(one.revertedFiles, ['draft.txt']);
  assert.equal(readFileSync(join(root, 'draft.txt'), 'utf8'), '原始\n');
});

test('整轮强制回滚仍保留同轮用户新建草稿，只有明确选中文件确认后才覆盖', async t => {
  const { root, session, repo, checkpoints } = await checkpointFixture(t, 'creaone-force-scope-');
  const before = await checkpoints.captureBefore(session.id, 'force-scope-turn', 'codex', repo);
  writeFileSync(join(root, 'draft.txt'), 'Agent 修改\n');
  writeFileSync(join(root, 'user-draft.txt'), '用户同轮新建\n');
  const checkpoint = await checkpoints.captureAfter(before, repo, [], [
    { filePath: 'draft.txt', afterHash: sha256('Agent 修改\n') },
  ]);
  assert.equal(checkpoint.files.find(file => file.filePath === 'draft.txt').ownership, 'confirmed');
  assert.equal(checkpoint.files.find(file => file.filePath === 'user-draft.txt').ownership, 'unowned');
  writeFileSync(join(root, 'draft.txt'), '用户后续编辑\n');

  const confirmation = await conflictConfirmation(() => checkpoints.revertTurn(session.id, 'force-scope-turn', false));
  assert.equal(readFileSync(join(root, 'user-draft.txt'), 'utf8'), '用户同轮新建\n');

  const forcedTurn = await checkpoints.revertTurn(session.id, 'force-scope-turn', true, undefined, confirmation);
  assert.equal(forcedTurn.reverted, true);
  assert.equal(forcedTurn.partial, true);
  assert.deepEqual(forcedTurn.revertedFiles, ['draft.txt']);
  assert.deepEqual(forcedTurn.skippedFiles, [{ filePath: 'user-draft.txt', reason: 'unowned' }]);
  assert.equal(readFileSync(join(root, 'draft.txt'), 'utf8'), '原始\n');
  assert.equal(readFileSync(join(root, 'user-draft.txt'), 'utf8'), '用户同轮新建\n');

  const userConfirmation = await conflictConfirmation(() => checkpoints.revertFile(checkpoint.id, 'user-draft.txt', true));
  const one = await checkpoints.revertFile(checkpoint.id, 'user-draft.txt', true, userConfirmation);
  assert.deepEqual(one.revertedFiles, ['user-draft.txt']);
  assert.equal(existsSync(join(root, 'user-draft.txt')), false);
});

test('整轮强制回滚跳过检查点生成前已被手改的文件，只覆盖已确认文件', async t => {
  const { root, session, repo, checkpoints } = await checkpointFixture(t, 'creaone-force-changed-');
  writeFileSync(join(root, 'a.txt'), 'A 原始\n');
  const before = await checkpoints.captureBefore(session.id, 'force-changed-turn', 'codex', repo);
  writeFileSync(join(root, 'draft.txt'), 'Agent 写 B\n');
  writeFileSync(join(root, 'draft.txt'), '用户检查点前手改 B\n');
  writeFileSync(join(root, 'a.txt'), 'Agent 写 A\n');
  const checkpoint = await checkpoints.captureAfter(before, repo, [], [
    { filePath: 'draft.txt', afterHash: sha256('Agent 写 B\n') },
    { filePath: 'a.txt', afterHash: sha256('Agent 写 A\n') },
  ]);
  assert.equal(checkpoint.files.find(file => file.filePath === 'draft.txt').ownership, 'changed');
  assert.equal(checkpoint.files.find(file => file.filePath === 'a.txt').ownership, 'confirmed');
  writeFileSync(join(root, 'a.txt'), '用户检查点后手改 A\n');

  const confirmation = await conflictConfirmation(() => checkpoints.revertTurn(session.id, 'force-changed-turn', false));
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), '用户检查点后手改 A\n');
  assert.equal(readFileSync(join(root, 'draft.txt'), 'utf8'), '用户检查点前手改 B\n');

  const forcedTurn = await checkpoints.revertTurn(session.id, 'force-changed-turn', true, undefined, confirmation);
  assert.equal(forcedTurn.reverted, true);
  assert.equal(forcedTurn.partial, true);
  assert.deepEqual(forcedTurn.revertedFiles, ['a.txt']);
  assert.deepEqual(forcedTurn.skippedFiles, [
    { filePath: 'draft.txt', reason: 'changed', detail: 'content_changed' },
  ]);
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'A 原始\n');
  assert.equal(readFileSync(join(root, 'draft.txt'), 'utf8'), '用户检查点前手改 B\n');

  const draftConfirmation = await conflictConfirmation(() => checkpoints.revertFile(checkpoint.id, 'draft.txt', true));
  const one = await checkpoints.revertFile(checkpoint.id, 'draft.txt', true, draftConfirmation);
  assert.deepEqual(one.revertedFiles, ['draft.txt']);
  assert.equal(readFileSync(join(root, 'draft.txt'), 'utf8'), '原始\n');
});

test('外部引擎只声明路径而没有写后摘要时不会覆盖同文件手工编辑', async t => {
  const { root, session, repo, checkpoints } = await checkpointFixture(t, 'creaone-declared-checkpoint-');
  const before = await checkpoints.captureBefore(session.id, 'declared-turn', 'codex', repo);
  writeFileSync(join(root, 'draft.txt'), '外部引擎申报写入\n');
  const checkpoint = await checkpoints.captureAfter(before, repo, [], [{ filePath: 'draft.txt' }]);
  assert.equal(checkpoint.files[0].ownership, 'unverified');
  writeFileSync(join(root, 'draft.txt'), '用户同文件手工编辑\n');

  const result = await checkpoints.revertFile(checkpoint.id, 'draft.txt', false);
  assert.equal(result.reverted, false);
  assert.equal(result.partial, true);
  assert.deepEqual(result.skippedFiles, [
    { filePath: 'draft.txt', reason: 'unverified', detail: 'missing_after_digest' },
  ]);
  assert.equal(readFileSync(join(root, 'draft.txt'), 'utf8'), '用户同文件手工编辑\n');
});

test('首次工具写入前的人工修改会打断归属证据，普通整轮回滚保留现场', async t => {
  const { root, session, repo, checkpoints } = await checkpointFixture(t, 'creaone-pre-write-edit-');
  const before = await checkpoints.captureBefore(session.id, 'pre-write-edit', 'codex', repo);
  writeFileSync(join(root, 'draft.txt'), '用户工具前编辑\n');
  writeFileSync(join(root, 'draft.txt'), 'Agent 写入\n');
  const checkpoint = await checkpoints.captureAfter(before, repo, [],
    writeEvidence('用户工具前编辑\n', 'Agent 写入\n', 0o644));
  assert.equal(checkpoint.files[0].ownership, 'changed');
  const result = await checkpoints.revertTurn(session.id, 'pre-write-edit', true);
  assert.equal(result.reverted, false);
  assert.deepEqual(result.skippedFiles, [
    { filePath: 'draft.txt', reason: 'changed', detail: 'write_chain_changed' },
  ]);
  assert.equal(readFileSync(join(root, 'draft.txt'), 'utf8'), 'Agent 写入\n');
});

test('同轮两次工具写入之间有人工修改时不会用整轮回滚覆盖', async t => {
  const { root, session, repo, checkpoints } = await checkpointFixture(t, 'creaone-between-writes-');
  const before = await checkpoints.captureBefore(session.id, 'between-writes', 'codex', repo);
  writeFileSync(join(root, 'draft.txt'), '第一次 Agent 写入\n');
  writeFileSync(join(root, 'draft.txt'), '用户中间编辑\n');
  writeFileSync(join(root, 'draft.txt'), '第二次 Agent 写入\n');
  const checkpoint = await checkpoints.captureAfter(before, repo, [], [{
    filePath: 'draft.txt',
    writes: [
      { beforeHash: sha256('原始\n'), afterHash: sha256('第一次 Agent 写入\n'), beforeMode: 0o644, afterMode: 0o644 },
      { beforeHash: sha256('用户中间编辑\n'), afterHash: sha256('第二次 Agent 写入\n'), beforeMode: 0o644, afterMode: 0o644 },
    ],
  }]);
  assert.equal(checkpoint.files[0].ownership, 'changed');
  const result = await checkpoints.revertTurn(session.id, 'between-writes', true);
  assert.equal(result.reverted, false);
  assert.equal(readFileSync(join(root, 'draft.txt'), 'utf8'), '第二次 Agent 写入\n');
});

test('整轮回滚保留精确文件权限，并识别检查点后的单独 chmod', {
  skip: process.platform === 'win32',
}, async t => {
  for (const mode of [0o600, 0o640, 0o664, 0o700, 0o775]) {
    const { root, session, repo, checkpoints } = await checkpointFixture(
      t, `creaone-mode-${mode.toString(8)}-`);
    const file = join(root, 'draft.txt');
    chmodSync(file, mode);
    const beforeMode = statSync(file).mode & 0o777;
    const before = await checkpoints.captureBefore(session.id, 'mode-turn-' + mode, 'codex', repo);
    writeFileSync(file, 'Agent 保留权限\n');
    chmodSync(file, beforeMode);
    const checkpoint = await checkpoints.captureAfter(before, repo, [],
      writeEvidence('原始\n', 'Agent 保留权限\n', beforeMode));
    assert.equal(checkpoint.files[0].ownership, 'confirmed');
    assert.equal(checkpoint.files[0].modeBefore, beforeMode);
    assert.equal(checkpoint.files[0].modeAfter, beforeMode);
    chmodSync(file, 0o600);
    if (beforeMode !== 0o600) {
      await assert.rejects(checkpoints.revertTurn(session.id, 'mode-turn-' + mode, false), { code: 40901 });
      chmodSync(file, beforeMode);
    }
    const result = await checkpoints.revertTurn(session.id, 'mode-turn-' + mode, false);
    assert.equal(result.reverted, true);
    assert.equal(statSync(file).mode & 0o777, beforeMode);
    assert.equal(readFileSync(file, 'utf8'), '原始\n');
  }
});

test('整轮回滚恢复已删除文件时保留原权限', {
  skip: process.platform === 'win32',
}, async t => {
  const previousUmask = process.umask(0o022);
  try {
    const { root, session, repo, checkpoints } = await checkpointFixture(t, 'creaone-git-restore-deleted-');
    const path = join(root, 'draft.txt');
    chmodSync(path, 0o664);
    const beforeMode = statSync(path).mode & 0o777;
    const original = readFileSync(path, 'utf8');
    const before = await checkpoints.captureBefore(session.id, 'restore-deleted', 'codex', repo);
    rmSync(path);
    const checkpoint = await checkpoints.captureAfter(before, repo, [], [{
      filePath: 'draft.txt',
      writes: [{
        beforeHash: sha256(original),
        afterHash: '',
        beforeMode,
        afterMode: null,
      }],
    }]);
    assert.equal(checkpoint.files[0].ownership, 'confirmed');

    const result = await checkpoints.revertTurn(session.id, 'restore-deleted', false);
    assert.equal(result.reverted, true);
    assert.equal(readFileSync(path, 'utf8'), original);
    assert.equal(statSync(path).mode & 0o777, beforeMode);
  } finally {
    process.umask(previousUmask);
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

test('A-4：检查点新建 CAS、异常保留 beforeRef 且不覆原始错误、drop 保护已完成检查点与旧值 CAS', async t => {
  const { GitCheckpoints } = await import('../src/storage/git-checkpoints.ts');
  const { Store } = await import('../src/storage/db.ts');
  const home = mkdtempSync(join(tmpdir(), 'creaone-a4-cp-'));
  const root = join(home, 'repo');
  const data = join(home, 'data');
  mkdirSync(root);
  const g = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  g('init', '-q');
  writeFileSync(join(root, 'a.txt'), '初始');
  const store = new Store(data);
  t.after(() => store.close());
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const sessionId = store.createSession({ workspaceId: store.workspaces()[0].id }).id;
  const cp = new GitCheckpoints(store, data);

  // 1. captureBefore 严格零 OID 新建 CAS：同 turnId 引用已存在时拒绝静默覆写
  const existing = await cp.captureBefore(sessionId, 'turn-cas', 'codex', root);
  await assert.rejects(() => cp.captureBefore(sessionId, 'turn-cas', 'codex', root));
  assert.equal(g('rev-parse', '--verify', existing.beforeRef), existing.beforeTree);

  // 2. captureAfter 写库异常时保留 beforeRef 与 DB 记录，且不覆盖原始异常
  writeFileSync(join(root, 'a.txt'), '变更后');
  const origComplete = store.completeCheckpoint.bind(store);
  store.completeCheckpoint = () => { throw new Error('DB_COMPLETE_FAIL'); };
  await assert.rejects(() => cp.captureAfter(existing), /DB_COMPLETE_FAIL/u);
  store.completeCheckpoint = origComplete;
  assert.equal(g('rev-parse', '--verify', existing.beforeRef), existing.beforeTree, '异常时必须保留 beforeRef');
  assert.ok(store.checkpoint(existing.id), '异常时必须保留 DB 占位记录');
  const afterRef = existing.beforeRef.replace(/before$/u, 'after');
  assert.throws(() => g('rev-parse', '--verify', afterRef), '未落库的 afterRef 应已通过旧值 CAS 清理');

  // 3. 正常完成后 drop() 拒绝误删已完成检查点
  const done = await cp.captureAfter(existing);
  assert.ok(done?.afterTree);
  await cp.drop(done);
  assert.ok(store.checkpoint(done.id), '已完成检查点不得被 drop() 删除');
  assert.equal(g('rev-parse', '--verify', existing.beforeRef), existing.beforeTree);

  // 4. 未完成检查点 drop() 使用旧值 CAS：引用被改为新 OID 时拒绝误删
  const pending = await cp.captureBefore(sessionId, 'turn-cas-drop', 'codex', root);
  writeFileSync(join(root, 'b.txt'), '新内容');
  const newTree = await captureTree(root, root, { fromCurrentIndex: true });
  g('update-ref', pending.beforeRef, newTree);
  await assert.rejects(() => cp.drop(pending), /OID 与记录不一致/u);
  assert.equal(g('rev-parse', '--verify', pending.beforeRef), newTree, '不得误删已被覆盖的新引用');
});

test('P0-1：无差异清理仅在引用删除成功后删库；releaseUnchanged 只在证实无改动时清理', async t => {
  const { GitCheckpoints } = await import('../src/storage/git-checkpoints.ts');
  const { Store } = await import('../src/storage/db.ts');
  const home = mkdtempSync(join(tmpdir(), 'creaone-p01-cp-'));
  const root = join(home, 'repo');
  const data = join(home, 'data');
  mkdirSync(root);
  const g = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  g('init', '-q');
  writeFileSync(join(root, 'a.txt'), '初始');
  const store = new Store(data);
  t.after(() => store.close());
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const sessionId = store.createSession({ workspaceId: store.workspaces()[0].id }).id;
  const cp = new GitCheckpoints(store, data);

  // 1. 正常无差异：引用与 DB 记录一并清理
  const clean = await cp.captureBefore(sessionId, 'turn-clean', 'codex', root);
  await cp.captureAfter(clean);
  assert.equal(store.checkpoint(clean.id), undefined);
  assert.throws(() => g('rev-parse', '--verify', clean.beforeRef));

  // 2. 无差异分支引用删除失败：保留 DB 记录并上报原始异常
  const pendingClean = await cp.captureBefore(sessionId, 'turn-clean-fail', 'codex', root);
  const origCaptureAfter = cp.captureAfter.bind(cp);
  // 通过把引用预先改指到其它对象模拟引用锁/删除失败，并直接调用底层无差异分支。
  const otherTree = g('write-tree');
  g('update-ref', pendingClean.beforeRef, otherTree);
  await assert.rejects(() => origCaptureAfter(pendingClean), /Git 检查点操作失败/u);
  assert.ok(store.checkpoint(pendingClean.id), '引用删除失败时不得删除 DB 占位记录');
  g('update-ref', '-d', pendingClean.beforeRef, otherTree);
  store.deleteCheckpoint(pendingClean.id);

  // 3. releaseUnchanged：工作树已改动时保留引用与 DB 记录
  const failed = await cp.captureBefore(sessionId, 'turn-merge-fail', 'codex', root);
  writeFileSync(join(root, 'a.txt'), '合并已写入');
  assert.equal(await cp.releaseUnchanged(failed), false);
  assert.ok(store.checkpoint(failed.id));
  assert.equal(g('rev-parse', '--verify', failed.beforeRef), failed.beforeTree);

  // 4. 工作树恢复原状（回滚完整）后才允许清理；引用被改指时拒绝清理并保留记录
  writeFileSync(join(root, 'a.txt'), '初始');
  const movedTree = g('write-tree');
  g('update-ref', failed.beforeRef, movedTree);
  await assert.rejects(() => cp.releaseUnchanged(failed), /OID 与记录不一致/u);
  assert.ok(store.checkpoint(failed.id));
  g('update-ref', failed.beforeRef, failed.beforeTree);
  assert.equal(await cp.releaseUnchanged(failed), true);
  assert.equal(store.checkpoint(failed.id), undefined);
  assert.throws(() => g('rev-parse', '--verify', failed.beforeRef));
  assert.equal(await cp.releaseUnchanged(failed), false, '重复清理应幂等无副作用');

  // 5. 完成后重复清理/释放均不得删除已完成检查点
  const done = await cp.captureBefore(sessionId, 'turn-done', 'codex', root);
  writeFileSync(join(root, 'a.txt'), '完成变更');
  const persisted = await cp.captureAfter(done);
  assert.ok(persisted?.afterTree);
  assert.equal(await cp.releaseUnchanged(persisted), false);
  await cp.drop(persisted);
  assert.ok(store.checkpoint(persisted.id));
  assert.equal(g('rev-parse', '--verify', done.beforeRef), done.beforeTree);
});

test('P1-1：inspectMergeCheckpoint 区分 fresh、reuse、reconcile_only、引用改指、DB 缺失残留与部分落盘冲突', async t => {
  const { GitCheckpoints } = await import('../src/storage/git-checkpoints.ts');
  const { Store } = await import('../src/storage/db.ts');
  const home = mkdtempSync(join(tmpdir(), 'creaone-p11-cp-'));
  const root = join(home, 'repo');
  const data = join(home, 'data');
  mkdirSync(root);
  const g = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  g('init', '-q');
  writeFileSync(join(root, 'a.txt'), 'base\n');
  const store = new Store(data);
  const sessionId = store.createSession({ workspaceId: store.workspaces()[0].id }).id;
  let cp = new GitCheckpoints(store, data);

  // 1. fresh
  assert.equal((await cp.inspectMergeCheckpoint({
    sessionId, taskId: 'task-1', repoRoot: root, scope: root, expectedFiles: ['a.txt'], allFilesMatchTarget: false,
  })).action, 'fresh');

  // 2. DB 写入失败后复用既有检查点（已确认完整回滚）
  const existing = await cp.captureBefore(sessionId, 'task-1', 'codex', root, root, ['a.txt']);
  assert.equal((await cp.inspectMergeCheckpoint({
    sessionId, taskId: 'task-1', repoRoot: root, scope: root, expectedFiles: ['a.txt'], allFilesMatchTarget: false,
  })).action, 'reuse');

  // 3. 重开 Store 后仍可安全识别 reuse 与 reconcile_only
  store.close();
  const reopened = new Store(data);
  t.after(() => reopened.close());
  t.after(() => rmSync(home, { force: true, recursive: true }));
  cp = new GitCheckpoints(reopened, data);
  writeFileSync(join(root, 'a.txt'), 'merged\n');
  assert.equal((await cp.inspectMergeCheckpoint({
    sessionId, taskId: 'task-1', repoRoot: root, scope: root, expectedFiles: ['a.txt'], allFilesMatchTarget: true,
  })).action, 'reconcile_only');

  // 4. 部分落盘 / 用户后续编辑（既不等于 beforeTree 也不完全等于目标）必须拒绝
  writeFileSync(join(root, 'a.txt'), 'user-edited\n');
  await assert.rejects(() => cp.inspectMergeCheckpoint({
    sessionId, taskId: 'task-1', repoRoot: root, scope: root, expectedFiles: ['a.txt'], allFilesMatchTarget: false,
  }), /保留现场/u);

  // 5. 引用改指拒绝
  writeFileSync(join(root, 'a.txt'), 'base\n');
  const otherTree = g('write-tree');
  writeFileSync(join(root, 'extra.txt'), 'x');
  const movedTree = await captureTree(root, root, { fromCurrentIndex: true });
  rmSync(join(root, 'extra.txt'));
  g('update-ref', existing.beforeRef, movedTree);
  await assert.rejects(() => cp.inspectMergeCheckpoint({
    sessionId, taskId: 'task-1', repoRoot: root, scope: root, expectedFiles: ['a.txt'], allFilesMatchTarget: false,
  }), /已被改指/u);
  g('update-ref', existing.beforeRef, existing.beforeTree);
  void otherTree;

  // 6. DB 缺失但 Git 引用残留：明确报核对提示而非 Git 退出码 128
  const orphanRef = existing.beforeRef.replace('task-1', 'task-orphan');
  g('update-ref', orphanRef, existing.beforeTree);
  await assert.rejects(() => cp.inspectMergeCheckpoint({
    sessionId, taskId: 'task-orphan', repoRoot: root, scope: root, expectedFiles: ['a.txt'], allFilesMatchTarget: false,
  }), /数据库中缺少对应记录/u);

  // 7. captureBeforeAttempt 创建独立引用与独立记录键并保留旧引用
  const attemptCp = await cp.captureBeforeAttempt(sessionId, 'task-1', 'a2', 'codex', root, root, ['a.txt']);
  assert.match(attemptCp.beforeRef, /\/task-1\/attempts\/a2\/before$/u);
  assert.equal(attemptCp.turnId, 'task-1__attempt_a2');
  assert.equal(g('rev-parse', '--verify', existing.beforeRef), existing.beforeTree);
});

test('P1-2：afterTree 已完成时区分缺回滚证据拒绝、完整回滚返回 new_attempt、afterRef 改指拒绝与日志按 taskId 隔离', async t => {
  const { WriteJournal } = await import('../src/storage/write-journal.ts');
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-p12-cp-')));
  const root = join(home, 'repo');
  const data = join(home, 'data');
  mkdirSync(root, { recursive: true });
  mkdirSync(data, { recursive: true });
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
  const g = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim();
  g('init');
  writeFileSync(join(root, 'a.txt'), 'base\n');
  g('add', 'a.txt');
  g('commit', '-m', 'init');
  const store = new Store(data);
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  const ws = store.createWorkspace({ name: 'p12', kind: 'coding', rootPath: root });
  const sessionId = store.createSession({ workspaceId: ws.id, title: 'p12' }).id;
  const cp = new GitCheckpoints(store, data);
  const journal = new WriteJournal(store, data);

  // 1) 同父轮次双任务同路径日志严格按 taskId 隔离
  const w1 = journal.prepareMerge(sessionId, 'parent-1', 'a.txt', { bytes: Buffer.from('base\n'), mode: 0o644 },
    { bytes: Buffer.from('taskA\n'), mode: 0o644 }, { taskId: 'task-a', checkpointId: 'cp-a' });
  const w2 = journal.prepareMerge(sessionId, 'parent-1', 'a.txt', { bytes: Buffer.from('base\n'), mode: 0o644 },
    { bytes: Buffer.from('taskB\n'), mode: 0o644 }, { taskId: 'task-b', checkpointId: 'cp-b' });
  assert.deepEqual(journal.mergeEntriesForTask(sessionId, 'parent-1', 'task-a').map(e => e.id), [w1]);
  assert.deepEqual(journal.mergeEntriesForTask(sessionId, 'parent-1', 'task-b').map(e => e.id), [w2]);
  journal.markMergeRolledBack([w1], new Map([['a.txt', true]]));
  assert.equal(journal.mergeEntriesForTask(sessionId, 'parent-1', 'task-a')[0].metadata.rolledBack, true);
  assert.equal(journal.mergeEntriesForTask(sessionId, 'parent-1', 'task-b')[0].metadata.rolledBack, false);

  // 2) 检查点已有 afterTree 且磁盘回到 beforeTree
  const before = await cp.captureBefore(sessionId, 'task-a', 'codex', root, root, ['a.txt']);
  writeFileSync(join(root, 'a.txt'), 'merged\n');
  const completed = await cp.captureAfter(before, root, ['a.txt']);
  assert.ok(completed?.afterTree);
  writeFileSync(join(root, 'a.txt'), 'base\n');

  // 缺少完整回滚证据 → 必须拒绝重试
  await assert.rejects(() => cp.inspectMergeCheckpoint({
    sessionId, taskId: 'task-a', repoRoot: root, scope: root, expectedFiles: ['a.txt'],
    allFilesMatchTarget: false, rollbackVerified: false, unverifiedRollbackFiles: ['a.txt'],
  }), /回滚未确认文件：a\.txt/u);

  // 有完整回滚证据 → 返回 new_attempt，保留旧检查点
  const plan = await cp.inspectMergeCheckpoint({
    sessionId, taskId: 'task-a', repoRoot: root, scope: root, expectedFiles: ['a.txt'],
    allFilesMatchTarget: false, rollbackVerified: true,
  });
  assert.equal(plan.action, 'new_attempt');
  assert.equal(plan.previousCheckpoint.id, before.id);
  assert.equal(plan.attemptKey, '2');

  // afterRef 被改指 → 拒绝重试
  const storedCompleted = store.checkpoint(completed.id);
  g('update-ref', storedCompleted.afterRef, before.beforeTree);
  await assert.rejects(() => cp.inspectMergeCheckpoint({
    sessionId, taskId: 'task-a', repoRoot: root, scope: root, expectedFiles: ['a.txt'],
    allFilesMatchTarget: false, rollbackVerified: true,
  }), /已被改指或丢失/u);
});
