import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { workflowDeliveryEvidence } from '../common/workflow-delivery.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { classifyDraftFiles, detectSecret, draftPreviewDigest } from '../src/runtime/task-draft.ts';
import { WorkflowPipelineEngine } from '../src/runtime/workflow-pipeline.ts';
import { Store } from '../src/storage/db.ts';
import { detectGitRepo, entries } from '../src/storage/git-checkpoints.ts';
import { GitWorktrees } from '../src/storage/git-worktrees.ts';

const fixture = (...parts) => parts.join('');

const entry = (hash, mode = '100644') => ({ hash, mode });

test('试改归类区分 Agent 原有、试改新增与试改修改，密钥识别只看高置信度特征', () => {
  const base = new Map([['keep.txt', entry('k')], ['gone.txt', entry('g')], ['old.txt', entry('o')]]);
  const agent = new Map([['keep.txt', entry('k')], ['feature.txt', entry('a1')]]);
  const current = new Map([
    ['keep.txt', entry('k')], ['feature.txt', entry('t1')], ['added.txt', entry('t2', '100755')],
    ['gone.txt', entry('g2')], ['old.txt', entry('o')],
  ]);
  const files = classifyDraftFiles({
    current, base, agent, stats: new Map([['feature.txt', { additions: 3, deletions: 1 }]]),
  });
  // 范围按相对基线的改动算：Agent 删掉、试改又原样恢复的 old.txt 不需要合入，不在清单里。
  assert.deepEqual(files, [
    { filePath: 'added.txt', additions: 0, deletions: 0, origin: 'trial', excludable: true },
    { filePath: 'feature.txt', additions: 3, deletions: 1, origin: 'trial-modified', excludable: true },
    { filePath: 'gone.txt', additions: 0, deletions: 0, origin: 'trial-modified', excludable: true },
  ]);
  // 与 Agent 原候选一致的文件不可排除；只有执行位不同也算试改。
  const same = new Map([['keep.txt', entry('k')], ['feature.txt', entry('a1')]]);
  assert.deepEqual(classifyDraftFiles({ current: same, base, agent, stats: new Map() }).map(file => [file.filePath, file.origin]), [
    ['feature.txt', 'agent'], ['gone.txt', 'agent'], ['old.txt', 'agent'],
  ]);
  assert.deepEqual(classifyDraftFiles({
    current: new Map([['keep.txt', entry('k', '100755')]]), base, agent, stats: new Map(),
  }).find(file => file.filePath === 'keep.txt'),
  { filePath: 'keep.txt', additions: 0, deletions: 0, origin: 'trial-modified', excludable: true });
  // 没有登记过 Agent 候选时，所有改动都是可排除的试改。
  assert.deepEqual(classifyDraftFiles({ current, base, agent: null, stats: new Map() }).map(file => file.excludable),
    [true, true, true]);

  assert.equal(detectSecret(Buffer.from(fixture('-----BEGIN RSA ', 'PRIVATE KEY-----\nabc\n-----END RSA ', 'PRIVATE KEY-----'))), '私钥文件');
  assert.equal(detectSecret(Buffer.from(fixture('aws: AK', 'IAABCDEFGHIJKLMNOP'))), 'AWS 访问密钥');
  assert.equal(detectSecret(Buffer.from(fixture('export TOKEN=sk-', 'proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123'))), 'OpenAI 或 Anthropic 风格密钥');
  assert.equal(detectSecret(Buffer.from(fixture('https://x/?token=gh', 'p_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345'))), 'GitHub 令牌');
  assert.equal(detectSecret(Buffer.from(fixture('slack xox', 'b-123456789012-abcdefghij'))), 'Slack 令牌');
  assert.equal(detectSecret(Buffer.from(fixture('gitlab gl', 'pat-ABCDEFGHIJKLMNOP'))), 'GitLab 令牌');
  assert.equal(detectSecret(Buffer.from(fixture('google AI', 'zaABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'))), 'Google API 密钥');
  // 普通内容、短占位值与二进制文件不算密钥。
  assert.equal(detectSecret(Buffer.from('sk-short\nAKIA12\ntask-result-abcdefghijklmnopqrst')), null);
  assert.equal(detectSecret(Buffer.from(fixture('const key = "sk-', 'proj-xxxxxxxx";\n risks: task-abcdefghijklmnopqrstuvwxyz'))), null);
  assert.equal(detectSecret(Buffer.concat([Buffer.from([0, 1, 2]), Buffer.alloc(8000), Buffer.from(fixture('AK', 'IAABCDEFGHIJKLMNOP'))])), null);

  const input = {
    taskId: 't', agentTree: 'a', currentTree: 'c', target: { branch: 'main', head: 'h1' },
    automaticExclusions: ['b.txt', 'a.txt'],
  };
  const digest = draftPreviewDigest(input);
  assert.equal(draftPreviewDigest({ ...input, automaticExclusions: ['a.txt', 'b.txt'] }), digest);
  for (const changed of [
    { taskId: 'other' }, { agentTree: null }, { currentTree: 'c2' }, { target: { branch: 'main', head: 'h2' } },
    { automaticExclusions: ['a.txt'] },
  ]) assert.notEqual(draftPreviewDigest({ ...input, ...changed }), digest);
  assert.match(digest, /^[a-f0-9]{64}$/u);
});

test('候选树只在临时索引里排除试改文件，采纳只认冻结的候选且不改登记引用', async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-draft-tree-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'repo');
  mkdirSync(root);
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  writeFileSync(join(root, 'a.txt'), '基线');
  writeFileSync(join(root, '.gitignore'), 'ignored.txt\n');
  git('add', '.');
  git('-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-c', 'user.name=CreaOne',
    '-c', 'user.email=test@creaone.local', 'commit', '-q', '-m', '基线');
  const head = git('rev-parse', 'HEAD');
  const repo = detectGitRepo(root);
  const trees = new GitWorktrees(join(home, 'data'));
  const { worktreePath, baseTree } = await trees.createWorktree(repo, 'session', '123456789');
  const worktreeHead = execFileSync('git', ['-C', worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  writeFileSync(join(worktreePath, 'a.txt'), 'Agent 改动');
  writeFileSync(join(worktreePath, 'b.txt'), 'Agent 新增');
  await trees.diffWorktree(worktreePath, baseTree);
  const readyRef = 'refs/creaone/worktrees/session/123456789/ready';
  const agentTree = git('rev-parse', readyRef);
  writeFileSync(join(worktreePath, 'a.txt'), 'Agent 改动\n试改');
  writeFileSync(join(worktreePath, 'c.txt'), '试改新增');
  writeFileSync(join(worktreePath, 'ignored.txt'), '被忽略的试改');

  const preview = await trees.previewWorktree(repo, worktreePath, baseTree);
  assert.equal(preview.agentTree, agentTree);
  // 被 Git 忽略的文件本来就不在候选里。
  assert.deepEqual(preview.files.map(file => file.filePath), ['a.txt', 'b.txt', 'c.txt']);
  const overrides = [{ path: 'c.txt', entry: null }, { path: 'a.txt', entry: (await entries(repo, agentTree)).get('a.txt') }];
  const candidate = await trees.candidateTree(repo, preview.tree, overrides);
  // 候选只取决于给定的树对象：之后写到磁盘上的内容不会让它变化。
  writeFileSync(join(worktreePath, 'late.txt'), '读取之后才保存的内容');
  assert.equal(await trees.candidateTree(repo, preview.tree, overrides), candidate);
  rmSync(join(worktreePath, 'late.txt'));
  assert.equal(git('ls-tree', '-r', '--name-only', candidate), '.gitignore\na.txt\nb.txt');
  assert.equal(git('show', candidate + ':a.txt'), 'Agent 改动');
  // 计算候选不改动工作树、分支、主工作区和登记引用。
  assert.equal(readFileSync(join(worktreePath, 'a.txt'), 'utf8'), 'Agent 改动\n试改');
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), '基线');
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('rev-parse', readyRef), agentTree);
  assert.equal(execFileSync('git', ['-C', worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), worktreeHead);
  const staged = execFileSync('git', ['-C', worktreePath, 'status', '--porcelain'], { encoding: 'utf8' })
    .split('\n').filter(line => line && !line.startsWith('??'));
  assert.equal(staged.some(line => line[0] !== ' '), false);

  // 采纳按候选合入：试改新增的 c.txt 被排除，a.txt 换回 Agent 版本。
  assert.deepEqual(await trees.mergeWorktree(repo, worktreePath, baseTree, false, { candidate: { tree: candidate, overrides } }),
    ['a.txt', 'b.txt']);
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'Agent 改动');
  assert.equal(existsSync(join(root, 'c.txt')), false);
  assert.equal(existsSync(join(root, 'ignored.txt')), false);

  // 送审后试改又变化：重算出的候选与冻结的不一致，采纳被拒绝。
  const second = await trees.createWorktree(repo, 'session', '87654321');
  writeFileSync(join(second.worktreePath, 'a.txt'), '第二份 Agent 改动');
  await trees.diffWorktree(second.worktreePath, second.baseTree);
  writeFileSync(join(second.worktreePath, 'a.txt'), '试改');
  const frozen = (await trees.previewWorktree(repo, second.worktreePath, second.baseTree)).tree;
  writeFileSync(join(second.worktreePath, 'a.txt'), '送审之后的改动');
  await assert.rejects(trees.mergeWorktree(repo, second.worktreePath, second.baseTree, false,
    { candidate: { tree: frozen, overrides: [] } }), { code: 40001, message: '试改在送审后又有变化，无法采纳：请重新预览并送审' });
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'Agent 改动');
  // 没有送审过的任务沿用原来的规则：当前内容必须等于登记的候选。
  await assert.rejects(trees.mergeWorktree(repo, second.worktreePath, second.baseTree, false), { code: 40001 });
});

/** 建一个带受管工作树的已完成任务；agentFiles 写在 Agent 候选里，trialFiles 写在其后的试改里。 */
async function completedTask(data, root, options = {}) {
  const sessionId = options.sessionId;
  const store = options.store ?? new Store(data);
  const trees = new GitWorktrees(data);
  store.createAgentTask({
    id: options.taskId, sessionId, parentTurnId: options.parentTurnId ?? 'turn-draft', masterHarness: 'creaone-native',
    workerHarness: 'creaone-native', role: '编辑', taskPrompt: '修改文件', mode: 'workspace_write', modelId: 'primary',
  });
  const tree = await trees.createWorktree(detectGitRepo(root), sessionId, options.taskId);
  for (const [path, content] of Object.entries(options.agentFiles)) writeFileSync(join(tree.worktreePath, path), content);
  const files = await trees.diffWorktree(tree.worktreePath, tree.baseTree);
  store.updateAgentTask(options.taskId, { ...tree, files, status: 'completed' });
  if (!options.store) store.close();
  return tree;
}

test('受管工作树的试改经预览确认后冻结为候选，采纳只合入候选内容', { timeout: 120_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-task-draft-')));
  const root = join(home, 'repo');
  const data = join(home, 'data');
  mkdirSync(root);
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  const commit = message => git('-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', '-c', 'user.name=CreaOne',
    '-c', 'user.email=test@creaone.local', 'commit', '-q', '-m', message);
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  writeFileSync(join(root, 'note.txt'), '基线');
  writeFileSync(join(root, '.gitignore'), 'ignored.txt\n');
  git('add', '.');
  commit('基线');
  const head = git('rev-parse', 'HEAD');
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
  const store = new Store(data);
  const workspace = store.createWorkspace({ name: '仓库', kind: 'coding', rootPath: root });
  const sessionId = store.createSession({ workspaceId: workspace.id }).id;
  const tree = await completedTask(data, root, {
    sessionId, taskId: 'draft-task', store, agentFiles: { 'note.txt': 'Agent 改动', 'agent.txt': 'Agent 新增' },
  });
  await completedTask(data, root, { sessionId, taskId: 'plain-task', store, agentFiles: { 'plain.txt': '仅 Agent 改动' } });
  store.close();
  let runtime;
  const start = async () => { runtime = await startRuntime({ host: createKeychain(), home: data }); };
  t.after(async () => { await runtime?.close(); rmSync(home, { recursive: true, force: true }); });
  await start();
  const api = async (path, method = 'GET', body) => (await fetch(runtime.config.baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
  })).json();
  const tasksPath = '/sessions/' + sessionId + '/tasks';
  const draftPath = tasksPath + '/draft-task/draft';
  const mergePath = tasksPath + '/draft-task/merge';

  const worktreeHead = execFileSync('git', ['-C', tree.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  // 用户在受管工作树里试改：改 Agent 文件、新增文件、放入疑似密钥和被忽略的文件。
  writeFileSync(join(tree.worktreePath, 'note.txt'), 'Agent 改动\n试改补充');
  writeFileSync(join(tree.worktreePath, 'trial.txt'), '试改新增');
  writeFileSync(join(tree.worktreePath, 'secret.txt'), fixture('TOKEN=sk-', 'proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ\n'));
  writeFileSync(join(tree.worktreePath, 'ignored.txt'), '被忽略的试改');

  const preview = (await api(draftPath)).data;
  assert.equal(preview.canSubmit, true, JSON.stringify(preview.blockers));
  assert.equal(preview.target.branch, branch);
  assert.equal(preview.target.head, head);
  assert.equal(preview.worktreeBranch, tree.worktreeBranch);
  assert.deepEqual(preview.files.map(file => [file.filePath, file.origin, file.excludable]), [
    ['agent.txt', 'agent', false], ['note.txt', 'trial-modified', true], ['trial.txt', 'trial', true],
  ]);
  assert.deepEqual(preview.files.map(file => [file.filePath, file.additions, file.deletions]), [
    ['agent.txt', 1, 0], ['note.txt', 2, 1], ['trial.txt', 1, 0],
  ]);
  assert.deepEqual(preview.excluded, [
    { filePath: 'secret.txt', reason: '含疑似密钥（OpenAI 或 Anthropic 风格密钥），未带入候选' },
  ]);
  assert.equal(preview.trial.files, 2);
  assert.equal(preview.additions, preview.files.reduce((sum, file) => sum + file.additions, 0));
  assert.equal(preview.deletions, preview.files.reduce((sum, file) => sum + file.deletions, 0));
  assert.equal(preview.trial.additions + preview.files.find(file => file.origin === 'agent').additions, preview.additions);
  assert.match(preview.previewDigest, /^[a-f0-9]{64}$/u);

  // 未确认、预览过期、排除项不是试改文件都会被拒绝，且不产生候选。
  assert.equal((await api(draftPath, 'POST', { previewDigest: preview.previewDigest })).code, 40001);
  assert.equal((await api(draftPath, 'POST', { confirmed: true, previewDigest: '0'.repeat(64) })).code, 40901);
  for (const excludeFiles of [['agent.txt'], ['../outside.txt'], ['secret.txt']]) {
    assert.equal((await api(draftPath, 'POST', { confirmed: true, previewDigest: preview.previewDigest, excludeFiles })).code, 40001);
  }
  assert.equal((await api(tasksPath)).data.find(task => task.id === 'draft-task').draft, undefined);

  const submitted = await api(draftPath, 'POST', {
    confirmed: true, previewDigest: preview.previewDigest, excludeFiles: ['note.txt'],
  });
  assert.equal(submitted.code, 0, submitted.message);
  assert.equal(submitted.data.reused, false);
  assert.equal(submitted.data.task.status, 'completed');
  // 候选文件清单按相对基线的差异列出，采纳时以它为预期范围。
  assert.deepEqual(submitted.data.task.files.map(file => file.filePath), ['agent.txt', 'note.txt', 'trial.txt']);
  assert.equal(submitted.data.task.draft.candidateTree, submitted.data.candidateTree);
  assert.deepEqual(submitted.data.task.draft.excludeFiles, ['note.txt']);
  assert.equal(submitted.data.task.draft.trialFiles, 1);
  assert.deepEqual(submitted.data.task.draft.overrides.map(item => [item.path, item.entry === null]), [
    ['secret.txt', true], ['note.txt', false],
  ]);
  // 不移动工作树、不切分支、不提交、不推送：试改原样留在工作树里，主工作区没有变化。
  assert.equal(readFileSync(join(tree.worktreePath, 'note.txt'), 'utf8'), 'Agent 改动\n试改补充');
  assert.equal(existsSync(join(tree.worktreePath, 'secret.txt')), true);
  assert.equal(existsSync(join(tree.worktreePath, 'ignored.txt')), true);
  assert.equal(readFileSync(join(root, 'note.txt'), 'utf8'), '基线');
  assert.equal(existsSync(join(root, 'trial.txt')), false);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(execFileSync('git', ['-C', tree.worktreePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), worktreeHead);
  assert.equal(execFileSync('git', ['-C', tree.worktreePath, 'branch', '--show-current'], { encoding: 'utf8' }).trim(),
    tree.worktreeBranch);
  assert.equal(git('rev-parse', 'refs/creaone/worktrees/' + sessionId + '/draft-task/ready').length, 40);

  // 同一份预览重复提交不会生成新的候选，也不再发布事件。
  const again = await api(draftPath, 'POST', {
    confirmed: true, previewDigest: preview.previewDigest, excludeFiles: ['note.txt'],
  });
  assert.equal(again.data.reused, true);
  assert.equal(again.data.candidateTree, submitted.data.candidateTree);
  assert.deepEqual(again.data.task.draft, submitted.data.task.draft);
  const events = (await api('/sessions/' + sessionId + '/events')).data;
  assert.deepEqual(events.filter(event => event.type === 'task_draft_submitted').map(event => [event.role, event.payload.candidateTree]),
    [['system', submitted.data.candidateTree]]);

  // 换一组排除项是另一份候选：替换登记，任务仍然只有一个。
  const full = await api(draftPath, 'POST', { confirmed: true, previewDigest: preview.previewDigest });
  assert.equal(full.data.reused, false);
  assert.equal(full.data.task.draft.trialFiles, 2);
  assert.notEqual(full.data.candidateTree, submitted.data.candidateTree);
  assert.equal((await api(tasksPath)).data.filter(task => task.id === 'draft-task').length, 1);

  // 目标分支在预览后有了新提交：需要重新预览。
  writeFileSync(join(root, 'other.txt'), '主工作区分支上的新提交');
  git('add', '.');
  commit('主区新提交');
  const movedHead = git('rev-parse', 'HEAD');
  assert.equal((await api(draftPath, 'POST', { confirmed: true, previewDigest: preview.previewDigest })).code, 40901);

  // 试改在送审后又变化：采纳只认冻结的候选，直接拒绝。
  writeFileSync(join(tree.worktreePath, 'trial.txt'), '试改新增\n继续调整');
  const stale = await api(mergePath, 'POST', {});
  assert.equal(stale.code, 40001);
  assert.match(stale.message, /试改在送审后又有变化/u);
  assert.equal(existsSync(join(root, 'trial.txt')), false);
  const fresh = (await api(draftPath)).data;
  assert.equal(fresh.target.head, movedHead);
  assert.notEqual(fresh.previewDigest, preview.previewDigest);
  const latest = await api(draftPath, 'POST', { confirmed: true, previewDigest: fresh.previewDigest });
  assert.equal(latest.code, 0, latest.message);

  // 重启后草稿仍在：同一份预览重复提交不生成新候选，之后照常采纳。
  // 冻结的候选登记在独立引用上，Git 不会回收它；Agent 原候选的引用保持不变。
  const refs = git('for-each-ref', '--format=%(refname) %(objectname)', 'refs/creaone/worktrees/' + sessionId + '/draft-task');
  assert.equal(refs, `refs/creaone/worktrees/${sessionId}/draft-task/candidate ${latest.data.candidateTree}\nrefs/creaone/worktrees/${sessionId}/draft-task/ready ${git('rev-parse', 'refs/creaone/worktrees/' + sessionId + '/draft-task/ready')}`);
  await runtime.close();
  runtime = null;
  await start();
  const restored = (await api(tasksPath)).data.find(task => task.id === 'draft-task');
  assert.deepEqual(restored.draft, latest.data.task.draft);
  assert.equal(git('cat-file', '-e', restored.draft.candidateTree + '^{tree}'), '');
  assert.deepEqual(restored.files.map(file => file.filePath), ['agent.txt', 'note.txt', 'trial.txt']);
  const afterRestart = await api(draftPath, 'POST', { confirmed: true, previewDigest: fresh.previewDigest });
  assert.equal(afterRestart.data.reused, true);
  assert.equal(afterRestart.data.candidateTree, latest.data.candidateTree);

  // 主工作区在送审后被改动：沿用原有的冲突确认，不自动覆盖。
  writeFileSync(join(root, 'note.txt'), '主区手工改动');
  assert.equal((await api(mergePath, 'POST', {})).code, 40901);
  assert.equal(existsSync(join(root, 'trial.txt')), false);
  writeFileSync(join(root, 'note.txt'), '基线');
  const merged = await api(mergePath, 'POST', {});
  assert.equal(merged.code, 0, merged.message);
  assert.deepEqual(merged.data.mergedFiles, ['note.txt', 'agent.txt', 'trial.txt']);
  assert.equal(readFileSync(join(root, 'note.txt'), 'utf8'), 'Agent 改动\n试改补充');
  assert.equal(readFileSync(join(root, 'trial.txt'), 'utf8'), '试改新增\n继续调整');
  // 疑似密钥与被忽略的文件不进入主工作区。
  assert.equal(existsSync(join(root, 'secret.txt')), false);
  assert.equal(existsSync(join(root, 'ignored.txt')), false);
  assert.equal(merged.data.task.status, 'merged');
  assert.ok(merged.data.checkpointId);
  assert.equal(existsSync(tree.worktreePath), false);
  assert.equal(git('rev-parse', 'HEAD'), movedHead);
  // 工作树清理后，这个任务的两个登记引用一并删除。
  assert.equal(git('for-each-ref', 'refs/creaone/worktrees/' + sessionId + '/draft-task'), '');
  // 已采纳的任务不能再送审：按不能送审的原因报错，而不是提示预览过期。
  assert.equal((await api(draftPath)).data.canSubmit, false);
  assert.equal((await api(draftPath, 'POST', { confirmed: true, previewDigest: fresh.previewDigest })).code, 40001);
});

test('没有试改、没有受管工作树或所属运行未结束时不能送审', { timeout: 60_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-task-draft-block-')));
  const root = join(home, 'repo');
  const data = join(home, 'data');
  mkdirSync(root);
  execFileSync('git', ['-C', root, 'init', '-q']);
  execFileSync('git', ['-C', root, 'config', 'core.autocrlf', 'false']);
  writeFileSync(join(root, 'note.txt'), '基线');
  const store = new Store(data);
  const workspace = store.createWorkspace({ name: '仓库', kind: 'coding', rootPath: root });
  const sessionId = store.createSession({ workspaceId: workspace.id }).id;
  await completedTask(data, root, { sessionId, taskId: 'plain-task', store, agentFiles: { 'note.txt': 'Agent 改动' } });
  store.createAgentTask({
    id: 'plain-task2', sessionId, parentTurnId: 'turn-draft', masterHarness: 'creaone-native',
    workerHarness: 'creaone-native', role: '编辑', taskPrompt: '直接写入', mode: 'workspace', modelId: 'primary',
  });
  store.updateAgentTask('plain-task2', { status: 'completed', files: [] });
  store.createAgentTask({
    id: 'running-task', sessionId, parentTurnId: 'turn-draft', masterHarness: 'creaone-native',
    workerHarness: 'creaone-native', role: '编辑', taskPrompt: '进行中', mode: 'workspace', modelId: 'primary',
  });
  store.close();
  let runtime;
  t.after(async () => { await runtime?.close(); rmSync(home, { recursive: true, force: true }); });
  runtime = await startRuntime({ host: createKeychain(), home: data });
  const api = async path => (await fetch(runtime.config.baseUrl + path, {
    headers: { Authorization: 'Bearer ' + runtime.config.token },
  })).json();
  const tasksPath = '/sessions/' + sessionId + '/tasks';
  const blockers = async taskId => (await api(tasksPath + '/' + taskId + '/draft')).data.blockers;
  // 工作树内容与 Agent 候选一致：没有可送审的试改。
  assert.deepEqual(await blockers('plain-task'), ['工作树里没有新的试改：当前内容与 Agent 候选一致']);
  assert.deepEqual(await blockers('plain-task2'), ['该任务没有 CreaOne 创建的工作树，试改送审只支持受管工作树']);
  assert.match((await blockers('running-task')).join('\n'), /只有已完成、尚未采纳的任务才能把试改送审/u);
  // 不属于本会话的任务查不到。
  assert.equal((await api('/sessions/other/tasks/plain-task/draft')).code, 40401);
});

test('所属自由编排尚未结束时预览和送审接口都拒绝单独换候选', { timeout: 60_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-task-draft-dag-')));
  const root = join(home, 'repo');
  const data = join(home, 'data');
  mkdirSync(root);
  execFileSync('git', ['-C', root, 'init', '-q']);
  execFileSync('git', ['-C', root, 'config', 'core.autocrlf', 'false']);
  writeFileSync(join(root, 'note.txt'), '基线');
  const store = new Store(data);
  const workspace = store.createWorkspace({ name: '仓库', kind: 'coding', rootPath: root });
  const sessionId = store.createSession({ workspaceId: workspace.id }).id;
  const tree = await completedTask(data, root, {
    sessionId, taskId: 'dag-task', store, agentFiles: { 'note.txt': 'Agent 改动' },
  });
  const at = new Date().toISOString();
  store.run(`INSERT INTO dag_workflow_runs
    (id,session_id,workspace_id,turn_id,graph_id,graph_revision,graph_snapshot_json,prompt,
     trigger_source,trigger_reason,status,state_json,revision,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  'dag-run', sessionId, workspace.id, 'turn-dag', 'graph', 1, '{}', '任务',
  'manual', '测试', 'completed', JSON.stringify({ nodes: { impl: { attempts: [{ taskId: 'dag-task' }] } } }),
  1, at, at);
  store.close();
  let runtime;
  t.after(async () => { await runtime?.close(); rmSync(home, { recursive: true, force: true }); });
  runtime = await startRuntime({ host: createKeychain(), home: data });
  const api = async (path, method = 'GET', body) => (await fetch(runtime.config.baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
  })).json();
  const draftPath = '/sessions/' + sessionId + '/tasks/dag-task/draft';
  writeFileSync(join(tree.worktreePath, 'note.txt'), 'Agent 改动\n试改');
  const open = (await api(draftPath)).data;
  assert.equal(open.canSubmit, true, JSON.stringify(open.blockers));
  // 用户拿到预览后，运行又进入阻塞态；阻塞态不会触发会话忙碌的通用拦截，必须靠任务归属检查拒绝。
  const mutator = new Store(data);
  mutator.run('UPDATE dag_workflow_runs SET status=? WHERE id=?', 'blocked', 'dag-run');
  mutator.close();
  const blocked = (await api(draftPath)).data;
  assert.equal(blocked.canSubmit, false);
  assert.deepEqual(blocked.blockers, ['该任务所属的自由编排运行尚未结束，等运行结束或中止后再送审']);
  const submitted = await api(draftPath, 'POST', { confirmed: true, previewDigest: open.previewDigest });
  assert.equal(submitted.code, 40001);
  assert.match(submitted.message, /自由编排运行尚未结束/u);
});

test('试改送审把新候选登记到所属阶段并作废旧验证，手动采纳后合并进度如实更新', { timeout: 60_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-task-draft-run-')));
  const root = join(home, 'repo');
  const data = join(home, 'data');
  mkdirSync(root);
  execFileSync('git', ['-C', root, 'init', '-q']);
  execFileSync('git', ['-C', root, 'config', 'core.autocrlf', 'false']);
  writeFileSync(join(root, 'note.txt'), '基线');
  const store = new Store(data);
  const workspace = store.createWorkspace({ name: '仓库', kind: 'coding', rootPath: root });
  const sessionId = store.createSession({ workspaceId: workspace.id }).id;
  const tree = await completedTask(data, root, {
    sessionId, taskId: 'run-task', parentTurnId: 'turn-run', store, agentFiles: { 'note.txt': 'Agent 改动' },
  });
  const finishedAt = new Date(Date.now() - 60_000).toISOString();
  const reviewAt = new Date(Date.now() - 30_000).toISOString();
  const validation = {
    actionId: 'npm_test', status: 'passed', summary: '验证通过', testedContentDigest: 'a'.repeat(64),
    finalContentDigest: 'a'.repeat(64), executedAt: finishedAt, recordedAt: finishedAt,
  };
  const run = store.createWorkflowRun({
    sessionId, workspaceId: workspace.id, turnId: 'turn-run', mode: 'full', prompt: '带运行的试改', status: 'halted',
    currentPhase: 'halted', haltReason: 'merge_conflict', maxRounds: 3, profileSnapshot: store.orchestrationProfile(),
    graphSnapshot: undefined, activeEdgeIds: [], loopTriggered: false, mergeState: 'conflict', mergeCompleted: 0, mergeTotal: 1,
  });
  store.updateWorkflowRun(run.id, {
    planApproval: { version: 0, digest: 'd'.repeat(64), approvedAt: finishedAt, validationActions: ['npm_test'] },
    reviews: [{ round: 1, passed: true, summary: '审测通过', issues: [], startedAt: reviewAt, finishedAt: reviewAt }],
    stages: [{
      id: 'stage-run', phase: 'implementing', role: 'frontend', round: 1, harnessId: 'creaone-native', modelId: 'primary',
      taskId: 'run-task', status: 'completed', summary: '实现完成', finishedAt, changeApplied: false,
      files: [{ filePath: 'note.txt', additions: 1, deletions: 1 }], validationResults: [validation],
      reuseEvidence: {
        version: 1, inputDigest: 'i'.repeat(64), inputContextDigest: 'c'.repeat(64), contractDigest: 'd'.repeat(64),
        upstream: [], productDigest: 'p'.repeat(64), capturedAt: finishedAt,
      },
    }],
  });
  store.close();
  let runtime;
  t.after(async () => { await runtime?.close(); rmSync(home, { recursive: true, force: true }); });
  runtime = await startRuntime({ host: createKeychain(), home: data });
  const api = async (path, method = 'GET', body) => (await fetch(runtime.config.baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
  })).json();
  const tasksPath = '/sessions/' + sessionId + '/tasks';
  const draftPath = tasksPath + '/run-task/draft';
  const current = async () => (await api('/sessions/' + sessionId + '/workflows')).data.find(item => item.id === run.id);

  // 送审前：旧候选上的验证与审测结论有效，验收卡只差合并。
  const before = workflowDeliveryEvidence(await current());
  assert.deepEqual(before.validations.map(item => item.state), ['passed']);
  assert.equal(before.review.state, 'passed');
  assert.equal(before.acceptance.state, 'pending-merge');
  writeFileSync(join(tree.worktreePath, 'note.txt'), 'Agent 改动\n试改补充');
  writeFileSync(join(tree.worktreePath, 'trial.txt'), '试改新增');
  const preview = (await api(draftPath)).data;
  assert.equal(preview.canSubmit, true, JSON.stringify(preview.blockers));
  const submitted = await api(draftPath, 'POST', { confirmed: true, previewDigest: preview.previewDigest });
  assert.equal(submitted.code, 0, submitted.message);
  const stage = (await current()).stages.find(item => item.id === 'stage-run');
  assert.deepEqual(stage.files.map(file => file.filePath), ['note.txt', 'trial.txt']);
  assert.deepEqual(stage.validationResults, []);
  assert.equal(stage.draftSubmittedAt, submitted.data.task.draft.submittedAt);
  assert.notEqual(stage.reuseEvidence.productDigest, 'p'.repeat(64));
  assert.equal(stage.reuseEvidence.capturedAt, stage.draftSubmittedAt);
  const after = workflowDeliveryEvidence(await current());
  assert.equal(after.review.state, 'stale-implementation');
  assert.equal(after.review.label, '结论早于试改送审');
  assert.deepEqual(after.validations.map(item => [item.state, item.summary]),
    [['missing', '尚未在当前实现候选上执行']]);
  assert.deepEqual(after.changes.map(change => change.files.map(file => file.path)), [['note.txt', 'trial.txt']]);
  assert.equal(after.acceptance.state, 'unverified');
  assert.ok(after.blockers.some(item => item.includes('尚未在当前候选上执行')));

  // 用户在改动区采纳候选：阶段记为已合入，合并进度从冲突变为已完成；运行状态本身不变。
  const merged = await api(tasksPath + '/run-task/merge', 'POST', {});
  assert.equal(merged.code, 0, merged.message);
  assert.deepEqual(merged.data.mergedFiles, ['note.txt', 'trial.txt']);
  const adopted = await current();
  const adoptedStage = adopted.stages.find(item => item.id === 'stage-run');
  assert.equal(adoptedStage.changeApplied, true);
  assert.equal(adoptedStage.fileFingerprints.length, 2);
  assert.equal(adopted.mergeState, 'completed');
  assert.equal(adopted.mergeCompleted, 1);
  assert.equal(adopted.status, 'halted');
  assert.equal(adopted.mergeFinishedAt >= stage.draftSubmittedAt, true);
  const delivered = workflowDeliveryEvidence(adopted);
  assert.equal(delivered.acceptance.merge.state, 'completed');
  assert.equal(delivered.unmerged.length, 0);
  // 仍然缺少对应当前候选的验证与审测，不能算已验收。
  assert.equal(delivered.acceptance.state, 'unverified');
});

test('流水线只在运行未结算时阻止送审，同一次送审只登记一次', async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-task-draft-pipeline-')));
  const store = new Store(home);
  t.after(() => { store.close(); rmSync(home, { recursive: true, force: true }); });
  const sessionId = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID }).id;
  const task = store.createAgentTask({
    id: 'pipeline-task', sessionId, parentTurnId: 'turn-p', masterHarness: 'creaone-native', workerHarness: 'creaone-native',
    role: '编辑', taskPrompt: '修改', mode: 'workspace_write', modelId: 'primary',
  });
  const createRun = status => store.createWorkflowRun({
    sessionId, workspaceId: PERSONAL_WORKSPACE_ID, turnId: 'turn-p', mode: 'full', prompt: '试改登记', status,
    currentPhase: status, maxRounds: 3, profileSnapshot: store.orchestrationProfile(), graphSnapshot: undefined,
    activeEdgeIds: [], loopTriggered: false,
  });
  const published = [];
  const pipeline = new WorkflowPipelineEngine({
    store, orchestrator: { abortSessionTasks: async () => {} }, assertSessionIdle: () => {}, publish: (type, data) => {
      if (type === 'workflow_updated') published.push(data.run);
    }, registry: { has: () => true },
  });
  const record = store.agentTask(task.id);
  assert.deepEqual(pipeline.draftBlockers(record), []);
  const active = createRun('implementing');
  // 运行里还没有这个任务的阶段时不算它的所属运行。
  assert.deepEqual(pipeline.draftBlockers(record), []);
  store.updateWorkflowRun(active.id, { stages: [{
    id: 'stage-p', phase: 'implementing', role: 'frontend', round: 1, harnessId: 'creaone-native', modelId: 'primary',
    taskId: task.id, status: 'completed', summary: '实现', finishedAt: new Date().toISOString(),
    validationResults: [{ actionId: 'npm_test', status: 'passed', summary: '通过', executedAt: 'now', recordedAt: 'now' }],
  }] });
  assert.equal(pipeline.draftBlockers(record).length, 1);
  for (const status of ['awaiting_approval', 'reviewing', 'fixing']) {
    store.updateWorkflowRun(active.id, { status, currentPhase: status });
    assert.equal(pipeline.draftBlockers(record).length, 1, status);
  }
  for (const status of ['halted', 'completed', 'failed', 'cancelled']) {
    store.updateWorkflowRun(active.id, { status, currentPhase: status });
    assert.deepEqual(pipeline.draftBlockers(record), [], status);
  }
  const draft = {
    candidateTree: 'a'.repeat(40), previewDigest: 'b'.repeat(64), submittedAt: '2026-12-19T08:00:00.000Z', excludeFiles: [],
    overrides: [], trialFiles: 1,
  };
  const files = [{ filePath: 'trial.txt', additions: 3, deletions: 0 }];
  store.updateAgentTask(task.id, { files });
  pipeline.draftSubmitted(store.agentTask(task.id), draft);
  const stage = () => store.workflowRun(active.id).stages[0];
  assert.deepEqual(stage().files, files);
  assert.deepEqual(stage().validationResults, []);
  assert.equal(stage().draftSubmittedAt, draft.submittedAt);
  assert.equal(published.length, 1);
  // 之后重新执行的验证结果，在重复提交同一次送审时保留。
  const later = { actionId: 'npm_test', status: 'passed', summary: '重新验证', executedAt: 'later', recordedAt: 'later' };
  store.updateWorkflowRun(active.id, { stages: [{ ...stage(), validationResults: [later] }] });
  pipeline.draftSubmitted(store.agentTask(task.id), draft);
  assert.deepEqual(stage().validationResults, [later]);
  assert.equal(published.length, 1);
  // 新的一次送审再次作废旧结果。
  pipeline.draftSubmitted(store.agentTask(task.id), { ...draft, submittedAt: '2026-12-19T09:00:00.000Z' });
  assert.deepEqual(stage().validationResults, []);
  assert.equal(stage().draftSubmittedAt, '2026-12-19T09:00:00.000Z');
});

test('送审后把工作树改回 Agent 原始内容时，再次送审把候选换回原始内容', { timeout: 60_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-task-draft-revert-')));
  const root = join(home, 'repo');
  const data = join(home, 'data');
  mkdirSync(root);
  execFileSync('git', ['-C', root, 'init', '-q']);
  execFileSync('git', ['-C', root, 'config', 'core.autocrlf', 'false']);
  writeFileSync(join(root, 'note.txt'), '基线');
  const store = new Store(data);
  const workspace = store.createWorkspace({ name: '仓库', kind: 'coding', rootPath: root });
  const sessionId = store.createSession({ workspaceId: workspace.id }).id;
  const tree = await completedTask(data, root, {
    sessionId, taskId: 'revert-task', store, agentFiles: { 'note.txt': 'Agent 改动' },
  });
  store.close();
  let runtime;
  t.after(async () => { await runtime?.close(); rmSync(home, { recursive: true, force: true }); });
  runtime = await startRuntime({ host: createKeychain(), home: data });
  const api = async (path, method = 'GET', body) => (await fetch(runtime.config.baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
  })).json();
  const draftPath = '/sessions/' + sessionId + '/tasks/revert-task/draft';
  const submit = async () => {
    const preview = (await api(draftPath)).data;
    return api(draftPath, 'POST', { confirmed: true, previewDigest: preview.previewDigest });
  };
  writeFileSync(join(tree.worktreePath, 'note.txt'), 'Agent 改动\n试改');
  const first = await submit();
  assert.equal(first.code, 0, first.message);
  assert.equal(first.data.task.draft.trialFiles, 1);
  // 用户在工作树里把试改撤掉：没有新的试改，但允许再送审一次把候选换回 Agent 原始内容。
  writeFileSync(join(tree.worktreePath, 'note.txt'), 'Agent 改动');
  const preview = (await api(draftPath)).data;
  assert.equal(preview.canSubmit, true, JSON.stringify(preview.blockers));
  assert.equal(preview.trial.files, 0);
  assert.deepEqual(preview.files.map(file => [file.filePath, file.origin]), [['note.txt', 'agent']]);
  assert.match(preview.note, /送审会把候选换回原始内容/u);
  const second = await submit();
  assert.equal(second.code, 0, second.message);
  assert.equal(second.data.reused, false);
  assert.equal(second.data.task.draft.trialFiles, 0);
  assert.notEqual(second.data.candidateTree, first.data.candidateTree);
  const merged = await api('/sessions/' + sessionId + '/tasks/revert-task/merge', 'POST', {});
  assert.equal(merged.code, 0, merged.message);
  assert.deepEqual(merged.data.mergedFiles, ['note.txt']);
  assert.equal(readFileSync(join(root, 'note.txt'), 'utf8'), 'Agent 改动');
});

test('预览复核之后、冻结候选之前的自动保存不会进入候选', { timeout: 60_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-task-draft-race-')));
  const root = join(home, 'repo');
  const data = join(home, 'data');
  mkdirSync(root);
  execFileSync('git', ['-C', root, 'init', '-q']);
  execFileSync('git', ['-C', root, 'config', 'core.autocrlf', 'false']);
  writeFileSync(join(root, 'note.txt'), '基线');
  const store = new Store(data);
  const workspace = store.createWorkspace({ name: '仓库', kind: 'coding', rootPath: root });
  const sessionId = store.createSession({ workspaceId: workspace.id }).id;
  const tree = await completedTask(data, root, {
    sessionId, taskId: 'race-task', store, agentFiles: { 'note.txt': 'Agent 改动' },
  });
  store.close();
  let runtime;
  t.after(async () => { await runtime?.close(); rmSync(home, { recursive: true, force: true }); });
  runtime = await startRuntime({ host: createKeychain(), home: data });
  const api = async (path, method = 'GET', body) => (await fetch(runtime.config.baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
  })).json();
  const draftPath = '/sessions/' + sessionId + '/tasks/race-task/draft';
  const mergePath = '/sessions/' + sessionId + '/tasks/race-task/merge';
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  writeFileSync(join(tree.worktreePath, 'trial.txt'), '确认过的试改');

  // 送审会在仓库锁内把工作树再读一遍做复核。复核刚读完就模拟 IDE 自动保存：
  // 候选如果在这之后又读一次磁盘，就会收进这份用户没有确认过的内容。
  const previewWorktree = GitWorktrees.prototype.previewWorktree;
  let reads = 0;
  t.mock.method(GitWorktrees.prototype, 'previewWorktree', async function (repoRoot, worktreePath, baseTree) {
    const captured = await previewWorktree.call(this, repoRoot, worktreePath, baseTree);
    // 第 1 次是预览，第 2 次是送审在锁外的预检，第 3 次才是锁内的复核。
    if (++reads === 3) {
      writeFileSync(join(worktreePath, 'late.txt'), '复核之后自动保存的新文件');
      writeFileSync(join(worktreePath, 'note.txt'), 'Agent 改动\n复核之后自动保存的修改');
    }
    return captured;
  });
  const preview = (await api(draftPath)).data;
  assert.equal(preview.canSubmit, true, JSON.stringify(preview.blockers));
  const submitted = await api(draftPath, 'POST', { confirmed: true, previewDigest: preview.previewDigest });
  assert.equal(submitted.code, 0, submitted.message);
  assert.equal(reads, 3);
  // 候选等于用户确认过的那份内容：没有后来保存的文件，note.txt 仍是预览时的版本。
  const candidate = submitted.data.task.draft.candidateTree;
  assert.equal(git('ls-tree', '-r', '--name-only', candidate), 'note.txt\ntrial.txt');
  assert.equal(git('show', candidate + ':note.txt'), 'Agent 改动');
  assert.deepEqual(submitted.data.task.files.map(file => file.filePath), ['note.txt', 'trial.txt']);
  assert.equal(git('rev-parse', `refs/creaone/worktrees/${sessionId}/race-task/candidate`), candidate);
  // 磁盘上后来的改动既没有被带进候选，也不会在采纳时被悄悄丢掉：先要求重新预览。
  const stale = await api(mergePath, 'POST', {});
  assert.equal(stale.code, 40001);
  assert.match(stale.message, /试改在送审后又有变化/u);
  assert.equal(readFileSync(join(tree.worktreePath, 'note.txt'), 'utf8'), 'Agent 改动\n复核之后自动保存的修改');
  // 撤掉自动保存的内容后，采纳合入的正是确认过的内容。
  writeFileSync(join(tree.worktreePath, 'note.txt'), 'Agent 改动');
  rmSync(join(tree.worktreePath, 'late.txt'));
  const merged = await api(mergePath, 'POST', {});
  assert.equal(merged.code, 0, merged.message);
  assert.equal(readFileSync(join(root, 'note.txt'), 'utf8'), 'Agent 改动');
  assert.equal(readFileSync(join(root, 'trial.txt'), 'utf8'), '确认过的试改');
  assert.equal(existsSync(join(root, 'late.txt')), false);
});
