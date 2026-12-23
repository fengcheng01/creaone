import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { deliverableKind, deliverablePath, findDeliverableReferences } from '../common/deliverable.ts';
import { extractMarkdownFileRefs } from '../common/markdown-file-refs.ts';
import { describeDeliverable, inspectDeliverable, resolveDeliverable } from '../src/runtime/deliverables.ts';
import { Store } from '../src/storage/db.ts';

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-refs-')));
  const home = join(root, '.runtime');
  const store = new Store(home);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const { id: workspaceId } = store.createWorkspace({ name: '引用', kind: 'coding', rootPath: root });
  const session = store.createSession({ workspaceId });
  return { root, home, store, id: session.id };
}

test('统一识别正文、列表、表格、行内代码和链接中的固件、目录与多平台路径', () => {
  const markdown = [
    '产物目录 build/metalio_s31_wifi_v14/firmware/ 与文件 metalio_s31_wifi_v14.bin 已生成。',
    '- 列表：`build/meta/app.elf`、app.hex 与 资料/测试报告.pdf',
    '- Windows：C:\\Users\\Test User\\fw\\demo.bin',
    '',
    'build/my fw dir/boot.img',
    '',
    '| 文件 | 说明 |',
    '| --- | --- |',
    '| build/out/update.uf2 | 固件 |',
    '| 相对/路径/升级.img | 镜像 |',
    '| A & B/table-cell.map | 映射 |',
    '',
    '[发布说明](docs/发布%20说明.md)',
    '[固件目录](build/metalio_s31_wifi_v14/firmware/)',
    '普通文本 boot.map 与 build/meta/app.exe。',
    '冲突：one/shared.txt 与 two/shared.txt，短名 shared.txt。',
    '',
    '```',
    'build/ignored/secret.bin',
    '[忽略](build/ignored/link.elf)',
    '```',
    'Array.map、arr.map()、`Array.map`、`items.map`、node.js、window.location、v1.2.3、0x0800FC00、',
    'SHA256 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08。',
    '命令 `git diff -- demo.bin`、`npm run build -- output.bin`，外链 https://example.com/fw.bin 与 file:///tmp/fw.bin。',
    'abbr ...-incremental.bin 与 …-incremental.bin 不应猜测成完整文件名。',
  ].join('\n');
  const refs = [...extractMarkdownFileRefs(markdown)];
  const expected = [
    'build/metalio_s31_wifi_v14/firmware/',
    'metalio_s31_wifi_v14.bin',
    'build/meta/app.elf',
    'app.hex',
    '资料/测试报告.pdf',
    'C:\\Users\\Test User\\fw\\demo.bin',
    'build/my fw dir/boot.img',
    'build/out/update.uf2',
    '相对/路径/升级.img',
    'A & B/table-cell.map',
    'docs/发布 说明.md',
    'boot.map',
    'build/meta/app.exe',
    'one/shared.txt',
    'two/shared.txt',
    'shared.txt',
  ];
  for (const item of expected) assert.ok(refs.includes(item), `缺少识别结果：${item}`);
  assert.ok(!refs.some(item => item.includes('与')), '多个路径及其连接词被合并成一个引用');
  for (const ignored of ['secret.bin', 'link.elf', 'Array.map', 'arr.map', 'items.map', 'v1.2.3', '0x0800FC00', 'demo.bin', 'output.bin', 'fw.bin', 'incremental.bin']) {
    assert.ok(!refs.includes(ignored), `误识别：${ignored}`);
  }
  assert.ok(!refs.some(item => item.includes('example.com') || item.startsWith('file:')));
  assert.equal(deliverableKind('build/metalio_s31_wifi_v14/firmware/'), 'directory');
  assert.equal(deliverableKind('build/out/update.uf2'), 'file');
  assert.equal(deliverablePath('...-incremental.bin'), undefined);
  assert.equal(deliverablePath('Array.map'), undefined);
  assert.equal(deliverablePath('firmware.map'), 'firmware.map');

  const spans = findDeliverableReferences('产物目录 build/fw/，固件 fw.bin，版本 v1.2.3。');
  assert.deepEqual(spans.map(item => [item.path, item.kind]), [
    ['build/fw/', 'directory'],
    ['fw.bin', 'file'],
  ]);
});

test('目录引用按真实目录解析，二进制与固件只返回元数据而不读取内容', async t => {
  const { root, home, store, id } = fixture(t);
  mkdirSync(join(root, 'build', 'metalio', 'firmware'), { recursive: true });
  const binaryPath = join(root, 'build', 'metalio', 'firmware', 'metalio_s31.bin');
  writeFileSync(binaryPath, Buffer.alloc(2 * 1024 * 1024, 0x7f));
  writeFileSync(join(root, 'build', 'metalio', 'firmware', 'boot.elf'), 'ELF');

  const directory = resolveDeliverable(store, home, id, 'build/metalio/firmware/');
  assert.equal(directory.kind, 'directory');
  assert.equal(directory.target, join(root, 'build', 'metalio', 'firmware'));
  assert.equal(directory.referencePath, 'build/metalio/firmware');
  const directoryInfo = describeDeliverable(directory);
  assert.equal(directoryInfo.kind, 'directory');
  assert.equal(directoryInfo.bytes, 0);
  assert.equal(directoryInfo.path, directory.target);
  assert.equal(directoryInfo.text, undefined);

  const binary = resolveDeliverable(store, home, id, 'build/metalio/firmware/metalio_s31.bin');
  const info = await inspectDeliverable(binary);
  assert.equal(info.kind, 'file');
  assert.equal(info.bytes, 2 * 1024 * 1024);
  assert.ok(info.modified > 0);
  assert.equal(info.path, binaryPath);
  assert.equal(info.text, undefined);
  assert.equal(info.image, undefined);
  assert.equal(info.video, undefined);
  assert.equal(info.pdf, undefined);
  assert.equal(info.table, undefined);

  const elf = await inspectDeliverable(resolveDeliverable(store, home, id, 'build/metalio/firmware/boot.elf'));
  assert.equal(elf.kind, 'file');
  assert.equal(elf.text, undefined);
});

test('裸文件名优先使用同一回复与同一轮的目录上下文，组合后校验真实文件', t => {
  const { root, home, store, id } = fixture(t);
  mkdirSync(join(root, 'build', 'metalio', 'firmware'), { recursive: true });
  const firmware = join(root, 'build', 'metalio', 'firmware', 'metalio_s31.bin');
  writeFileSync(firmware, 'fw');
  writeFileSync(join(root, 'build', 'metalio', 'firmware', 'fw-incremental.bin'), 'inc');
  writeFileSync(join(root, 'build', 'metalio', 'firmware', 'other.bin'), 'other');

  const directoryMessage = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-dir',
    content: '产物目录：build/metalio/firmware/\n固件文件：metalio_s31.bin',
  });
  assert.equal(
    resolveDeliverable(store, home, id, 'metalio_s31.bin', { messageId: directoryMessage.id, turnId: 'turn-dir' }).target,
    firmware,
  );

  store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-cross',
    content: '本轮产物目录 build/metalio/firmware/',
  });
  const turnFile = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-cross',
    content: '已导出 metalio_s31.bin，供下载。',
  });
  assert.equal(
    resolveDeliverable(store, home, id, 'metalio_s31.bin', { messageId: turnFile.id, turnId: 'turn-cross' }).target,
    firmware,
  );

  const fullPathMessage = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-parent-dir',
    content: '已生成 `build/metalio/firmware/other.bin`，另附 `metalio_s31.bin`。',
  });
  assert.equal(
    resolveDeliverable(store, home, id, 'metalio_s31.bin', { messageId: fullPathMessage.id, turnId: 'turn-parent-dir' }).target,
    firmware,
  );

  assert.throws(
    () => resolveDeliverable(store, home, id, 'incremental.bin', { messageId: directoryMessage.id, turnId: 'turn-dir' }),
    error => error?.code === 40401 && error.deliverableReason === 'unresolved',
  );
  assert.throws(() => resolveDeliverable(store, home, id, '../secret.bin/'), error => error?.code === 40301);

  mkdirSync(join(root, 'first', 'out'), { recursive: true });
  mkdirSync(join(root, 'second', 'out'), { recursive: true });
  writeFileSync(join(root, 'first', 'out', 'same.bin'), 'first');
  writeFileSync(join(root, 'second', 'out', 'same.bin'), 'second');
  const ambiguousMessage = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-ambiguous',
    content: '目录 first/out/ 与 second/out/ 都存在 same.bin',
  });
  assert.throws(
    () => resolveDeliverable(store, home, id, 'same.bin', { messageId: ambiguousMessage.id, turnId: 'turn-ambiguous' }),
    error => error?.code === 40901 && error.deliverableReason === 'ambiguous'
      && error.candidates?.includes(join(root, 'first', 'out', 'same.bin'))
      && error.candidates?.includes(join(root, 'second', 'out', 'same.bin')),
  );
});

test('受管工作树按任务上下文解析，项目根与工作树同名时仅按上下文优先且链接仍被拒绝', t => {
  const { root, home, store, id } = fixture(t);
  mkdirSync(join(root, 'build'), { recursive: true });
  const rootFile = join(root, 'build', 'firmware.bin');
  writeFileSync(rootFile, 'root');
  const worktree = join(home, 'worktrees', id, 'task-1');
  mkdirSync(join(worktree, 'build'), { recursive: true });
  const worktreeFile = join(worktree, 'build', 'firmware.bin');
  writeFileSync(worktreeFile, 'worktree');
  store.createAgentTask({
    id: 'task-1',
    sessionId: id,
    parentTurnId: 'turn-worktree',
    masterHarness: 'codex',
    workerHarness: 'codex',
    role: 'worker',
    taskPrompt: '构建固件',
    mode: 'workspace_write',
    modelId: '',
  });
  store.updateAgentTask('task-1', { worktreePath: worktree, worktreeBranch: 'creaone/wt/test', status: 'completed' });

  const message = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-worktree',
    content: '构建产物：`build/firmware.bin`',
  });
  const contextual = resolveDeliverable(store, home, id, 'build/firmware.bin', {
    messageId: message.id,
    turnId: 'turn-worktree',
  });
  assert.equal(contextual.target, worktreeFile);
  assert.equal(contextual.referencePath, 'build/firmware.bin');
  assert.equal(contextual.kind, 'file');

  assert.equal(resolveDeliverable(store, home, id, worktreeFile).target, worktreeFile);
  assert.throws(
    () => resolveDeliverable(store, home, id, 'build/firmware.bin'),
    error => error?.code === 40901 && error.deliverableReason === 'ambiguous'
      && error.candidates?.includes(rootFile) && error.candidates?.includes(worktreeFile),
  );

  symlinkSync(rootFile, join(worktree, 'build', 'escape.bin'));
  assert.throws(
    () => resolveDeliverable(store, home, id, 'build/escape.bin', { messageId: message.id, turnId: 'turn-worktree' }),
    error => error?.code === 40301,
  );

  rmSync(worktree, { recursive: true, force: true });
  assert.equal(
    resolveDeliverable(store, home, id, 'build/firmware.bin', { messageId: message.id, turnId: 'turn-worktree' }).target,
    rootFile,
  );
});
