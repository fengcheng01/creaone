import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import ExcelJS from 'exceljs';
import { DeliverableError, inspectDeliverable, resolveDeliverable, resolveDeliverableWithJobs } from '../src/runtime/deliverables.ts';
import { deliverableFileRevision } from '../common/deliverable.ts';
import { DatabaseJobs } from '../src/storage/database-jobs.ts';
import { indexFileSources, indexCheckpointPaths } from '../src/storage/file-sources.ts';
import { replaceFile } from '../src/storage/file-state.ts';
import { fileVersions, readVersion } from '../src/storage/file-versions.ts';
import { sessionFiles } from '../src/storage/session-files.ts';
import { lookupSessionFile } from '../src/storage/session-file-lookup.ts';
import { Snapshots } from '../src/storage/snapshots.ts';
import { exportSpreadsheet, exportWord } from '../src/tools/office-tools.ts';
import { Store } from '../src/storage/db.ts';

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-files-')));
  const home = join(root, '.runtime');
  const store = new Store(home);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const { id } = store.createWorkspace({ name: '产物', kind: 'coding', rootPath: root });
  const session = store.createSession({ workspaceId: id });
  const file = (path, sid = session.id) => resolveDeliverable(store, home, sid, path);
  return { root, home, store, file, id: session.id };
}

test('产物按会话授权，支持反斜线和中文，安装包只返回元数据，文本在完整字符处截断', async t => {
  const { root, file } = fixture(t);
  mkdirSync(join(root, 'installer'));
  const name = 'BS工具集_10.0.11-dev_x64-setup.exe';
  const path = join(root, 'installer', name);
  writeFileSync(path, 'dummy');
  const info = await inspectDeliverable(file('installer\\' + name));
  assert.deepEqual(info, {
    path,
    referencePath: `installer/${name}`,
    name,
    kind: 'file',
    bytes: 5,
    modified: file(path).stat.mtimeMs,
    revision: deliverableFileRevision(file(path).stat),
  });
  const text = 'a'.repeat(65535);
  writeFileSync(join(root, '测试 1.md'), text + '🌱');
  const preview = await inspectDeliverable(file('测试 1.md'));
  assert.equal(preview.truncated, true);
  assert.ok(preview.text === text);
  writeFileSync(join(root, 'image.png'), Buffer.alloc(4194305));
  assert.equal((await inspectDeliverable(file('image.png'))).image, undefined);
  writeFileSync(join(root, 'binary.md'), '\0file');
  assert.equal((await inspectDeliverable(file('binary.md'))).text, undefined);
});

test('裸文件名合并当前根目录与会话清单，唯一候选可打开且同名冲突不猜测', async t => {
  const { root, home, store, file, id } = fixture(t);
  const snapshots = new Snapshots(store, home);
  const jobs = new DatabaseJobs(home);
  try {
    mkdirSync(join(root, 'web', 'nested'), { recursive: true });
    writeFileSync(join(root, 'web', 'nested', 'PFD_Edit.html'), '<html></html>');
    snapshots.write(id, 'edit', root, 'web/nested/PFD_Edit.html', '<html></html>');
    store.append(id, 'assistant', 'assistant_message', { turnId: 'edit', content: '修复 `PFD_Edit.html`' });
    assert.equal(file('PFD_Edit.html').target, join(root, 'web', 'nested', 'PFD_Edit.html'));
    assert.equal(
      (await resolveDeliverableWithJobs(store, home, id, 'PFD_Edit.html', jobs)).target,
      join(root, 'web', 'nested', 'PFD_Edit.html'),
    );

    writeFileSync(join(root, 'root.txt'), 'root');
    mkdirSync(join(root, 'other'));
    writeFileSync(join(root, 'other', 'root.txt'), 'nested');
    snapshots.write(id, 'other', root, 'other/root.txt', 'nested');
    assert.throws(() => file('root.txt'), error =>
      error?.code === 40901 && error.deliverableReason === 'ambiguous'
        && error.candidates?.includes(join(root, 'root.txt'))
        && error.candidates?.includes(join(root, 'other', 'root.txt')));
    await assert.rejects(
      resolveDeliverableWithJobs(store, home, id, 'root.txt', jobs),
      error => error?.code === 40901 && error.deliverableReason === 'ambiguous',
    );

    mkdirSync(join(root, 'one'));
    mkdirSync(join(root, 'two'));
    for (const directory of ['one', 'two']) {
      const path = `${directory}/report.txt`;
      writeFileSync(join(root, path), directory);
      snapshots.write(id, directory, root, path, directory);
    }
    assert.throws(() => file('report.txt'), error => error?.code === 40901 && /多个同名文件/u.test(error.message));
    await assert.rejects(
      resolveDeliverableWithJobs(store, home, id, 'report.txt', jobs),
      error => error?.code === 40901 && /多个同名文件/u.test(error.message),
    );
    let scans = 0;
    const direct = await resolveDeliverableWithJobs(store, home, id, 'one/report.txt', {
      run: async () => {
        scans++;
        throw new Error('完整路径不应扫描产物清单');
      },
    });
    assert.equal(direct.target, join(root, 'one', 'report.txt'));
    assert.equal(scans, 0);
    assert.throws(() => file('missing/report.txt'), { code: 40401 });
    assert.throws(() => file('missing/unique.txt'), { code: 40401 });
  } finally {
    await jobs.close();
  }
});

test('带目录引用只按明确位置定位，不再退回任意目录后缀或同名文件', async t => {
  const { root, home, store, file, id } = fixture(t);
  const nested = join(root, 'archive', 'Q40', '需求澄清与资料核对.md');
  mkdirSync(join(root, 'archive', 'Q40'), { recursive: true });
  writeFileSync(nested, '核对稿');
  const snapshots = new Snapshots(store, home);
  snapshots.write(id, 'nested', root, 'archive/Q40/需求澄清与资料核对.md', '核对稿');
  mkdirSync(join(root, 'archive', 'Q39'), { recursive: true });
  writeFileSync(join(root, 'archive', 'Q39', 'report.md'), 'Q39');
  snapshots.write(id, 'q39', root, 'archive/Q39/report.md', 'Q39');

  assert.equal(file('archive/Q40/需求澄清与资料核对.md').target, nested);
  assert.throws(() => file('Q40/需求澄清与资料核对.md'), error =>
    error?.code === 40401 && error.deliverableReason === 'missing');
  assert.throws(() => file('Q40/report.md'), { code: 40401 });
  mkdirSync(join(root, 'archive', 'Q40'), { recursive: true });
  writeFileSync(join(root, 'archive', 'Q40', 'report.md'), 'Q40');
  snapshots.write(id, 'q40', root, 'archive/Q40/report.md', 'Q40');
  assert.throws(() => file('Q40/report.md'), { code: 40401 });
  mkdirSync(join(root, 'other', 'Q40'), { recursive: true });
  writeFileSync(join(root, 'other', 'Q40', 'report.md'), 'other Q40');
  snapshots.write(id, 'other-q40', root, 'other/Q40/report.md', 'other Q40');
  assert.throws(() => file('Q40/report.md'), { code: 40401 });
  assert.equal(file('archive/Q40/report.md').target, join(root, 'archive', 'Q40', 'report.md'));

  const jobs = new DatabaseJobs(home);
  try {
    assert.equal(
      (await resolveDeliverableWithJobs(store, home, id, 'archive/Q40/需求澄清与资料核对.md', jobs)).target,
      nested,
    );
  } finally {
    await jobs.close();
  }

  const windowsCatalog = {
    files: [{ path: 'Q40\\需求澄清与资料核对.md' }],
    limited: false,
  };
  assert.deepEqual(
    lookupSessionFile(windowsCatalog, 'q40/需求澄清与资料核对.md', true),
    { status: 'found', path: 'Q40\\需求澄清与资料核对.md' },
  );
  assert.deepEqual(
    lookupSessionFile({
      files: [
        { path: 'one\\report.txt' },
        { path: 'two\\report.txt' },
      ],
      limited: false,
    }, 'archive\\Q39\\report.txt', true),
    { status: 'missing' },
  );
  assert.deepEqual(
    lookupSessionFile({
      files: [
        { path: 'first\\Q40\\report.md' },
        { path: 'second\\Q40\\report.md' },
      ],
      limited: false,
    }, 'q40/report.md', true),
    { status: 'missing' },
  );
  assert.deepEqual(
    lookupSessionFile({
      files: [{ path: 'archive\\Q40\\report.md' }],
      limited: true,
    }, 'q40/report.md', true),
    { status: 'incomplete' },
  );
  assert.deepEqual(
    lookupSessionFile({
      files: [{ path: 'one\\report.txt' }],
      limited: true,
    }, 'one\\report.txt', true),
    { status: 'found', path: 'one\\report.txt' },
  );
});

test('产物清单被截断时，裸文件名在工作线程查找且不阻塞主线程', async t => {
  const { root, home, store, file, id } = fixture(t);
  const one = join(root, 'one', 'report.txt');
  const two = join(root, 'two', 'report.txt');
  mkdirSync(join(root, 'one'));
  mkdirSync(join(root, 'two'));
  mkdirSync(join(root, 'fillers'));
  writeFileSync(one, 'one');
  writeFileSync(two, 'two');
  for (let index = 0; index < 1_999; index++) {
    writeFileSync(join(root, 'fillers', `f-${index}.txt`), 'x');
  }

  const insert = store.db.prepare(`INSERT INTO file_snapshots
    (id,session_id,turn_id,file_path,is_new,before_hash,after_hash,snapshot_path,mode,additions,deletions,diff_text,reverted,created_at,after_mode)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const add = (index, path) => insert.run(
    `limited-${index}`, id, 'limited', path, 1, '', '', null, null, 0, 0, '', 0,
    new Date(1_700_000_000_000 + index).toISOString(), null,
  );
  store.transaction(() => {
    add(0, join('two', 'report.txt'));
    for (let index = 0; index < 1_999; index++) add(index + 1, join('fillers', `f-${index}.txt`));
    add(2_000, join('one', 'report.txt'));
  });

  const catalog = sessionFiles(store, home, id);
  assert.equal(catalog.limited, true);
  assert.equal(catalog.files.length, 2_000);
  assert.ok(catalog.files.some(item => item.path === join('one', 'report.txt')));
  assert.ok(!catalog.files.some(item => item.path === join('two', 'report.txt')));
  assert.throws(() => file('report.txt'), error =>
    error?.code === 40901 && /清单不完整/u.test(error.message) && /完整路径/u.test(error.message));
  const jobs = new DatabaseJobs(home);
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 1);
  try {
    await assert.rejects(
      resolveDeliverableWithJobs(store, home, id, 'report.txt', jobs),
      error => error?.code === 40901 && /清单不完整/u.test(error.message),
    );
    await assert.rejects(
      resolveDeliverableWithJobs(store, home, id, 'old/report.txt', jobs),
      error => error?.code === 40401 && error.deliverableReason === 'missing',
    );
  } finally {
    clearInterval(timer);
    await jobs.close();
  }
  assert.ok(ticks > 0, '数据库工作线程查找期间主线程定时器应继续运行');
  assert.equal(file('one/report.txt').target, one);
  assert.equal(file('two/report.txt').target, two);
});

test('拒绝越界、运行时、设备、链接、目录与其他会话的导出文件', t => {
  const { root, home, store, file } = fixture(t);
  const a = store.createSession({ workspaceId: 'personal' });
  const b = store.createSession({ workspaceId: 'personal' });
  for (const s of [a, b]) mkdirSync(join(home, 'exports', s.id), { recursive: true });
  const path = join(home, 'exports', a.id, 'report.docx');
  writeFileSync(path, 'dummy');
  assert.equal(file(path, a.id).target, path);
  assert.equal(file('report.docx', a.id).target, path);
  assert.throws(() => file(path, b.id), { code: 40301 });
  symlinkSync(home, join(root, 'link'), 'junction');
  for (const input of ['../x', '..\\x', 'file:///tmp/a', '//server/x', 'C:foo', 'a:b', 'x\0x', path,
    'link/creaone.sqlite', '.runtime/creaone.sqlite']) assert.throws(() => file(input), { code: 40301 });
  linkSync(path, join(root, 'hardlink'));
  assert.throws(() => file('hardlink'), { code: 40301 });
  assert.throws(() => file('missing.txt'), { code: 40401 });
  assert.throws(() => file('.'), { code: 40401 });
});

test('会话产物跨历史分页去重，忽略命令、失败、外链、已移走和越界文件', async t => {
  const { root, home, store, id } = fixture(t);
  for (const name of ['任务 1.md', 'file.exe', 'report.xlsx', 'sample.txt', 'old.ts', 'fail.docx']) writeFileSync(join(root, name), name);
  store.append(id, 'assistant', 'assistant_message', {
    content: ['[报告](任务%201.md)', '| 文件 | file.exe |', '`missing.md` `./file.exe`', '```sh', '`sample.txt`', '```',
      '[网站 `sample.txt`](https://example.com)', '`../sample.txt`', '`.runtime/creaone.sqlite`'].join('\n'),
  });
  store.append(id, 'tool', 'tool_result', { toolName: 'office_export_word', ok: false, output: { filePath: 'fail.docx' } });
  store.append(id, 'tool', 'tool_result', { toolName: 'office_export_spreadsheet', ok: true, output: { filePath: join(root, 'report.xlsx') } });
  const snapshots = new Snapshots(store, home);
  snapshots.write(id, 't', root, 'old.ts', Buffer.from('after'));
  snapshots.write(id, 't', root, 'new.ts', Buffer.from('new'));
  for (let i = 0; i < 40; i++) {
    store.append(id, 'user', 'user_message', { content: '检查 `sample.txt`' });
    store.append(id, 'assistant', 'assistant_message', { content: '`report.xlsx` `old.ts`' });
  }
  store.append(id, 'assistant', 'assistant_message', { content: 'a'.repeat(1048576) });
  const jobs = new DatabaseJobs(home);
  try {
    const result = await jobs.run({ type: 'files', sessionId: id });
    assert.equal(result.limited, true);
    assert.deepEqual(Object.fromEntries(result.files.map(f => [f.path, f.source])), {
      '任务 1.md': 'mentioned', 'file.exe': 'mentioned', 'report.xlsx': 'export', 'old.ts': 'modified', 'new.ts': 'created',
    });
    assert.equal(result.files.length, 5);
    rmSync(join(root, 'file.exe'));
    assert.equal((await jobs.run({ type: 'files', sessionId: id })).files.length, 4);
  } finally { await jobs.close(); }
});

test('已撤销的导出不冒充交付，重新导出后按新一轮记录标注', t => {
  const { root, home, store, id } = fixture(t);
  const snapshots = new Snapshots(store, home);
  const path = 'old.docx';
  writeFileSync(join(root, path), 'before');
  const first = snapshots.write(id, 'first', root, path, Buffer.from('exported'));
  store.append(id, 'tool', 'tool_result', { turnId: 'first', toolName: 'office_export_word', ok: true, output: { filePath: join(root, path) } });
  snapshots.revert(first.id, false);
  assert.deepEqual(sessionFiles(store, home, id).files, []);
  const snapshot = snapshots.write(id, 'second', root, path, Buffer.from('new export'));
  store.append(id, 'tool', 'snapshot_created', { turnId: 'second', source: 'export', snapshot });
  assert.equal(sessionFiles(store, home, id).files[0].source, 'export');
});

test('个人产物只读取当前会话的导出目录，缺少目录时为空', t => {
  const { home, store } = fixture(t);
  const { id } = store.createSession({ workspaceId: 'personal' });
  const other = store.createSession({ workspaceId: 'personal' });
  assert.deepEqual(sessionFiles(store, home, id).files, []);
  mkdirSync(join(home, 'exports', id), { recursive: true });
  writeFileSync(join(home, 'exports', id, 'report.docx'), 'file');
  assert.deepEqual(sessionFiles(store, home, id).files.map(f => [f.path, f.source]), [['report.docx', 'export']]);
  assert.deepEqual(sessionFiles(store, home, other.id).files, []);
});

test('隔离线程预览 Word、Excel 多工作表和 CSV，限制行列与单元格大小', async t => {
  const { root, home, store, file, id } = fixture(t);
  const context = { sessionId: id, turnId: 'office', snapshots: new Snapshots(store, home) };
  await exportWord(root, { path: 'report.docx', title: '报告', sections: [{ heading: '数据', paragraphs: ['真实正文'] }] }, context);
  assert.match((await inspectDeliverable(file('report.docx'))).text, /真实正文/);
  const sheet = { name: '首次', columns: ['合计'], rows: [{ 合计: 0 }] };
  await exportSpreadsheet(root, { path: 'table.xlsx', sheets: [sheet, { ...sheet, name: '二月', rows: [{ 合计: 25 }] }] }, context);
  const first = await inspectDeliverable(file('table.xlsx'));
  assert.deepEqual(first.table.sheets, ['首次', '二月']);
  assert.deepEqual(first.table.rows, [['0']]);
  const second = await inspectDeliverable(file('table.xlsx'), '二月');
  assert.deepEqual(second.table.rows, [['25']]);
  writeFileSync(join(root, 'wide.csv'), Array(55).fill(['x'.repeat(500), ...Array(25).fill('y')].join(',')).join('\n'));
  const wide = await inspectDeliverable(file('wide.csv'));
  assert.equal(wide.table.rows.length, 50);
  assert.equal(wide.table.columns.length, 20);
  assert.equal(wide.table.rows[0][0].length, 256);
  assert.equal(wide.truncated, true);
});

test('损坏与超限文件保留操作入口，不发送整份内容', async t => {
  const { root, file } = fixture(t);
  for (const name of ['invalid.pdf', 'broken.xlsx', 'big.docx']) {
    writeFileSync(join(root, name), name === 'big.docx' ? Buffer.alloc(8388609) : 'invalid');
    const result = await inspectDeliverable(file(name));
    assert.ok(result.notice);
    assert.equal(result.name, name);
    assert.equal(result.pdf ?? result.table ?? result.text, undefined);
  }
  writeFileSync(join(root, 'test.pdf'), '%PDF-1.4\n');
  assert.equal((await inspectDeliverable(file('test.pdf'))).pdf.byteLength, 9);
});

test('常见视频产物返回内嵌播放类型，空文件和未支持格式保留普通文件信息', async t => {
  const { root, file } = fixture(t);
  for (const [name, mime] of [
    ['演示.MP4', 'video/mp4'], ['片段.m4v', 'video/mp4'], ['录屏.webm', 'video/webm'],
    ['镜头.mov', 'video/quicktime'], ['动画.ogv', 'video/ogg'],
  ]) {
    writeFileSync(join(root, name), Buffer.alloc(2048, 1));
    const info = await inspectDeliverable(file(name));
    assert.equal(info.video, mime);
    assert.equal(info.text, undefined);
  }
  writeFileSync(join(root, 'empty.mp4'), '');
  const empty = await inspectDeliverable(file('empty.mp4'));
  assert.equal(empty.video, undefined);
  assert.equal(empty.notice, '这是一个空文件。');
  writeFileSync(join(root, 'unsupported.mkv'), Buffer.alloc(2048, 1));
  assert.equal((await inspectDeliverable(file('unsupported.mkv'))).video, undefined);
});

test('文件版本跨页追溯到具体写入步骤，仅匹配哈希一致的副本', async t => {
  const { root, home, store, id } = fixture(t);
  const snapshots = new Snapshots(store, home);
  const { fileVersions, compareVersion, readVersion } = await import('../src/storage/file-versions.ts');
  const name = '报告.md';
  store.append(id, 'user', 'user_message', { turnId: 'a', content: '生成首版' });
  const first = snapshots.write(id, 'a', root, name, '第一版\n');
  store.append(id, 'tool', 'tool_result', { turnId: 'a', callId: 'step', ok: true, output: { snapshotId: first.id } });
  store.append(id, 'assistant', 'assistant_message', { turnId: 'a', content: '`报告.md`' });
  for (let i = 0; i < 30; i++) store.append(id, 'user', 'user_message', { turnId: 'other-' + i, content: '其他任务' });
  store.append(id, 'user', 'user_message', { turnId: 'b', content: '更新正文' });
  const second = snapshots.write(id, 'b', root, name, '第二版\n');
  store.append(id, 'assistant', 'assistant_message', { turnId: 'c', content: '[完成](报告.md)' });
  const { items } = fileVersions(store, home, id, name);
  assert.equal(items.length, 3);
  const version = items.find(row => row.id === first.id);
  assert.equal(version.callId, 'step');
  assert.equal(version.task, '生成首版');
  assert.equal(version.version, 'backup:' + second.id);
  assert.deepEqual(store.sourceTurn(id, 'a').map(ev => ev.type), ['user_message', 'tool_result', 'assistant_message']);
  const latest = items.find(row => row.id === second.id);
  assert.equal(latest.version, 'patch:' + second.id);
  assert.equal((await readVersion(store, home, id, name, latest.version)).bytes.toString(), '第二版\n');
  const comparison = await compareVersion(store, home, id, name, version.version);
  assert.match(comparison.diff, /-第二版\n\+第一版/);
  const other = store.createSession({ workspaceId: store.session(id).workspaceId });
  await assert.rejects(readVersion(store, home, other.id, name, version.version), { code: 40401 });
  assert.throws(() => store.sourceTurn(other.id, 'a'), { code: 40401 });
  writeFileSync(join(root, 'other.md'), 'other');
  await assert.rejects(readVersion(store, home, id, 'other.md', version.version), { code: 40401 });
  writeFileSync(join(home, 'snapshots', id, 'b', second.id + '.bak'), '已被修改');
  await assert.rejects(readVersion(store, home, id, name, version.version), { code: 40901 });
});

test('Git 检查点按仓库相对路径定位子目录项目，读取前后版本且拒绝非变更文件', async t => {
  const { root, home, store } = fixture(t);
  const { execFileSync } = await import('node:child_process');
  const { GitCheckpoints } = await import('../src/storage/git-checkpoints.ts');
  const { fileVersions, readVersion } = await import('../src/storage/file-versions.ts');
  const repo = join(root, 'repo');
  const folder = join(repo, '项目');
  mkdirSync(folder, { recursive: true });
  execFileSync('git', ['-C', repo, 'init', '-q']);
  const workspace = store.createWorkspace({ name: '子目录', kind: 'coding', rootPath: folder });
  const { id } = store.createSession({ workspaceId: workspace.id });
  const checkpoints = new GitCheckpoints(store, home);
  const path = join(folder, 'a.md');
  writeFileSync(path, 'before');
  writeFileSync(join(folder, 'secret.md'), 'unchanged');
  const before = await checkpoints.captureBefore(id, 'turn', 'codex', repo, folder);
  writeFileSync(path, 'after');
  const checkpoint = await checkpoints.captureAfter(before, folder);
  assert.deepEqual(sessionFiles(store, home, id).files.map(f => f.path), ['a.md']);
  assert.equal(indexCheckpointPaths(store, id), 0);
  const { items } = fileVersions(store, home, id, 'a.md');
  assert.equal(items.length, 2);
  for (const key of ['before', 'after']) {
    const version = key + ':' + checkpoint.id;
    const file = await readVersion(store, home, id, 'a.md', version);
    assert.equal(file.bytes.toString(), key);
    await assert.rejects(readVersion(store, home, id, 'secret.md', version), { code: 40401 });
  }
  store.updateCheckpointReverts(checkpoint.id, checkpoint.files.map(f => ({ ...f, reverted: true })));
  assert.equal(indexCheckpointPaths(store, id), 1);
  assert.equal(indexCheckpointPaths(store, id), 0);
  assert.deepEqual(sessionFiles(store, home, id).files, []);
});

test('删除后可以直接比较两份文本记录，不把提及的示例或链接当成可恢复文件', async t => {
  const { root, home, store, id } = fixture(t);
  const snapshots = new Snapshots(store, home);
  const { fileVersions, compareVersion } = await import('../src/storage/file-versions.ts');
  const path = '变更.md';
  snapshots.write(id, 'a', root, path, '第一版\n');
  snapshots.write(id, 'b', root, path, '第二版\n');
  snapshots.write(id, 'c', root, path, '第三版\n');
  store.append(id, 'assistant', 'assistant_message', { content: '`missing.md`', turnId: 'a' });
  rmSync(join(root, path));
  const catalog = sessionFiles(store, home, id);
  assert.deepEqual(catalog.files, []);
  assert.deepEqual(catalog.deleted.map(f => f.path), [path]);
  const { items, missing } = fileVersions(store, home, id, path);
  assert.ok(missing);
  const diff = await compareVersion(store, home, id, path, items[1].version, items[2].version);
  assert.match(diff.diff, /-第一版\n\+第二版/);
  assert.equal((await compareVersion(store, home, id, path, items[0].version)).missing, true);
  symlinkSync(home, join(root, path), 'junction');
  assert.deepEqual(sessionFiles(store, home, id).deleted, []);
  await assert.rejects(compareVersion(store, home, id, path, items[1].version, items[2].version), { code: 40301 });
});

test('来源预热分批让出线程，前台请求可抢先查询并从已提交的批次继续', async t => {
  const { home, store, id } = fixture(t);
  store.transaction(() => {
    for (let i = 0; i < 1200; i++) store.append(id, 'user', 'user_message', { turnId: 't' + i, content: String(i) });
  });
  const jobs = new DatabaseJobs(home);
  const warm = () => jobs.run({ type: 'sourceIndex', sessionId: id });
  const count = () => store.get('SELECT count(*) AS n FROM file_sources WHERE session_id=?', id).n;
  try {
    const [paused] = await Promise.all([warm(), jobs.run({ type: 'stats' })]);
    assert.equal(paused.pending, true);
    assert.ok(count() <= 512);
    assert.deepEqual(await warm(), { pending: true });
    assert.ok(count() >= 512 && count() <= 1024);
    const turn = await jobs.run({ type: 'sourceTurn', sessionId: id, turnId: 't1199' });
    assert.equal(turn[0].payload.content, '1199');
    assert.equal(count(), 1200);
    assert.deepEqual(await warm(), { pending: false });
  } finally { await jobs.close(); }
});

test('来源索引在取消后按批继续，重开数据库与追加事件不重复扫描，改写和删除会使旧记录失效', t => {
  const { home, store, id } = fixture(t);
  store.transaction(() => {
    for (let i = 0; i < 600; i++) store.append(id, 'user', 'user_message', { turnId: 't' + i, content: String(i) });
  });
  let count = 0;
  assert.throws(() => indexFileSources(store, id, () => { if (++count === 220) throw new Error('cancelled'); }), /cancelled/);
  assert.equal(indexFileSources(store, id), 600 - 128);
  assert.equal(indexFileSources(store, id), 0);
  const again = new Store(home, true);
  try {
    assert.equal(indexFileSources(again, id), 0);
    const last = store.append(id, 'assistant', 'assistant_message', { turnId: 't599', content: '`new.txt`' });
    assert.equal(indexFileSources(again, id), 1);
    store.run("UPDATE events SET payload_json=? WHERE id=?", JSON.stringify({ turnId: 't599', content: '`changed.txt`' }), last);
    assert.equal(indexFileSources(again, id), 1);
    const refs = () => again.all("SELECT path FROM file_sources WHERE session_id=? AND kind='mention'", id);
    assert.equal(refs().length, 1);
    assert.match(refs()[0].path, /changed\.txt$/u);
    store.run('DELETE FROM events WHERE id=?', last);
    assert.equal(refs().length, 0);
    store.deleteSession(id);
    assert.equal(again.get('SELECT count(*) AS n FROM file_sources WHERE session_id=?', id).n, 0);
    assert.equal(again.get('SELECT count(*) AS n FROM file_source_progress WHERE session_id=?', id).n, 0);
  } finally { again.close(); }
});

test('找回只新建文件，校验后出现的同名文件也不会被替换', t => {
  const { root, file } = fixture(t);
  const path = join(root, 'race.txt');
  assert.throws(() => replaceFile(path, { bytes: Buffer.from('new'), mode: 0o600 },
    () => writeFileSync(path, 'keep me'), { exclusive: true }), { code: 40901 });
  assert.equal(file('race.txt').stat.size, 7);
});

test('侧栏预览保留第 1 行留空、表头缺列与空工作表语义', async (t) => {
  const { root, file } = fixture(t);
  const build = async (name, setup) => {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('Sheet1');
    setup(sheet);
    await book.xlsx.writeFile(join(root, name));
  };
  await build('blank-first.xlsx', (sheet) => {
    sheet.getCell('A2').value = 'Alice';
    sheet.getCell('B2').value = 30;
    sheet.getCell('A3').value = 'Bob';
    sheet.getCell('B3').value = 25;
  });
  await build('partial-header.xlsx', (sheet) => {
    sheet.getCell('A1').value = '姓名';
    sheet.getCell('A2').value = '张三';
    sheet.getCell('B2').value = 123;
  });
  await build('empty-sheet.xlsx', () => {});

  const blank = await inspectDeliverable(file('blank-first.xlsx'));
  assert.equal(blank.table.totalRows, 2);
  assert.deepEqual(blank.table.columns, ['列 1', '列 2']);
  assert.deepEqual(blank.table.rows.map((row) => row[0]), ['Alice', 'Bob']);

  const partial = await inspectDeliverable(file('partial-header.xlsx'));
  assert.deepEqual(partial.table.columns, ['姓名', '列 2']);
  assert.equal(partial.table.totalRows, 1);
  assert.equal(partial.table.rows[0][1], '123');

  const empty = await inspectDeliverable(file('empty-sheet.xlsx'));
  assert.equal(empty.table.totalRows, 0);
  assert.deepEqual(empty.table.rows, []);
});

test('同一条回复中的裸文件名优先绑定同回复唯一完整路径，不被根目录同名副本抢先打开', async t => {
  const { root, home, store, id } = fixture(t);
  const { DeliverableError } = await import('../src/runtime/deliverables.ts');
  const { extractMessageFileTargets } = await import('../src/storage/message-file-lookup.ts');
  const { classifyExternalFilePath } = await import('../src/platform/paths.ts');

  const outsideDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-outside-')));
  t.after(() => rmSync(outsideDir, { recursive: true, force: true }));
  const originalVideo = join(outsideDir, 'CreaOne-Team.mp4');
  const outputVideo = join(outsideDir, 'CreaOne-Team_18mb.mp4');
  writeFileSync(originalVideo, 'orig');
  writeFileSync(outputVideo, 'out');
  // 即使工作区根目录恰有同名文件，也不能抢先替代同条回复已明确的完整目标。
  writeFileSync(join(root, 'CreaOne-Team_18mb.mp4'), 'wrong-root-copy');

  const msg = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-video',
    content: [
      `原文件：\`${originalVideo}\``,
      `压缩输出：\`${outputVideo}\``,
      '已输出 `CreaOne-Team_18mb.mp4` 供查看。',
    ].join('\n'),
  });

  // 输出完整路径与短名应指向同一工作区外目标，返回 needs_selection 且保留原文件独立。
  assert.throws(
    () => resolveDeliverable(store, home, id, outputVideo, { messageId: msg.id, turnId: 'turn-video' }),
    error => error instanceof DeliverableError && error.deliverableReason === 'needs_selection' && error.resolvedPath === outputVideo && error.canSelectFile === true,
  );
  assert.throws(
    () => resolveDeliverable(store, home, id, 'CreaOne-Team_18mb.mp4', { messageId: msg.id, turnId: 'turn-video' }),
    error => error instanceof DeliverableError && error.deliverableReason === 'needs_selection' && error.resolvedPath === outputVideo && error.canSelectFile === true,
  );
  assert.throws(
    () => resolveDeliverable(store, home, id, originalVideo, { messageId: msg.id, turnId: 'turn-video' }),
    error => error instanceof DeliverableError && error.deliverableReason === 'needs_selection' && error.resolvedPath === originalVideo,
  );

  // 同条回复出现两个同名不同目录的完整路径时，返回 ambiguous 并列出候选。
  const dup = extractMessageFileTargets(
    '比较 `E:\\dirA\\CreaOne-Team_18mb.mp4` 与 `E:\\dirB\\CreaOne-Team_18mb.mp4`，检查 `creaone-team_18mb.mp4`',
    'CreaOne-Team_18mb.mp4',
    true,
  );
  assert.deepEqual(dup, {
    status: 'ambiguous',
    candidates: ['E:\\dirA\\CreaOne-Team_18mb.mp4', 'E:\\dirB\\CreaOne-Team_18mb.mp4'],
  });

  // 裸文件名在同回复与清单均无匹配时返回 unresolved；仅回复提及不标记 hasHistoryHint。
  assert.throws(
    () => resolveDeliverable(store, home, id, 'unknown-clip.mp4', { messageId: msg.id, turnId: 'turn-video' }),
    error => error instanceof DeliverableError && error.deliverableReason === 'unresolved' && error.canSelectFile === true,
  );
  assert.throws(
    () => resolveDeliverable(store, home, id, 'missing/not-exist.mp4'),
    error => error instanceof DeliverableError && error.deliverableReason === 'missing' && error.hasHistoryHint === false,
  );

  // 硬性拒绝路径（凭证/运行时/设备/UNC/穿越）绝不提供选择外部文件授权。
  assert.equal(classifyExternalFilePath('\\\\server\\share\\video.mp4', home), 'denied');
  assert.equal(classifyExternalFilePath('\\\\?\\C:\\video.mp4', home), 'denied');
  assert.equal(classifyExternalFilePath('C:\\Users\\demo\\.ssh\\id_rsa', home), 'denied');
  assert.equal(classifyExternalFilePath(join(home, 'creaone.sqlite'), home), 'denied');
  assert.equal(classifyExternalFilePath('E:\\个人文件\\CreaOne-Team_18mb.mp4', home), 'selectable');
  assert.throws(
    () => resolveDeliverable(store, home, id, join(home, 'creaone.sqlite')),
    error => error instanceof DeliverableError && error.deliverableReason === 'denied' && error.canSelectFile === false,
  );

  // 跨会话不能借用其他会话的回复线索。
  const other = store.createSession({ workspaceId: store.session(id).workspaceId });
  assert.equal(
    resolveDeliverable(store, home, other.id, 'CreaOne-Team_18mb.mp4', { messageId: msg.id, turnId: 'turn-video' }).target,
    join(root, 'CreaOne-Team_18mb.mp4'),
  );
});

test('中文、空格、括号路径 + 根目录同名文件：短文件名不得被截断误开根目录副本', async t => {
  const { root, home, store, id } = fixture(t);
  const { DeliverableError } = await import('../src/runtime/deliverables.ts');
  const { extractMessageFileTargets } = await import('../src/storage/message-file-lookup.ts');
  const jobs = new DatabaseJobs(home);
  t.after(() => jobs.close());

  // 根目录放置同名干扰副本。
  writeFileSync(join(root, 'demo.mp4'), 'root-wrong-copy');
  const nestedDir = join(root, '个人文件 (归档)');
  mkdirSync(nestedDir, { recursive: true });
  const nestedFile = join(nestedDir, 'demo.mp4');
  writeFileSync(nestedFile, 'nested-real-video');

  // 覆盖尖括号、编码空格、嵌套行内代码链接、引用式链接以及链接目标另起一行等常见写法。
  const samples = [
    '见 [查看](<个人文件 (归档)/demo.mp4>)，也可点击 `demo.mp4`。',
    '见 [查看](个人文件%20(归档)/demo.mp4)，也可点击 `demo.mp4`。',
    '见 [`demo.mp4`](<个人文件 (归档)/demo.mp4>)，也可点击 `demo.mp4`。',
    '见 [查看][ref]，也可点击 `demo.mp4`。\n\n[ref]: <个人文件 (归档)/demo.mp4>',
    '见 [查看](\n<个人文件 (归档)/demo.mp4>\n)，也可点击 `demo.mp4`。',
    '见 [查看][ref]，也可点击 `demo.mp4`。\n\n[ref]:\n  <个人文件 (归档)/demo.mp4>',
  ];
  for (let index = 0; index < samples.length; index++) {
    const turnId = `turn-paren-${index}`;
    const msg = store.append(id, 'assistant', 'assistant_message', { turnId, content: samples[index] });
    assert.equal(
      resolveDeliverable(store, home, id, 'demo.mp4', { messageId: msg.id, turnId }).target,
      nestedFile,
      `同步解析样本 ${index} 误开了其他文件`,
    );
    assert.equal(
      (await resolveDeliverableWithJobs(store, home, id, 'demo.mp4', jobs, { messageId: msg.id, turnId })).target,
      nestedFile,
      `异步解析样本 ${index} 误开了其他文件`,
    );
  }

  // 无空格路径且链接目标另起一行。
  const plainDir = join(root, '个人文件');
  mkdirSync(plainDir, { recursive: true });
  const plainNestedFile = join(plainDir, 'demo.mp4');
  writeFileSync(plainNestedFile, 'plain-nested-video');
  const multilinePlainMsg = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-multiline-plain',
    content: '见 [查看](\n个人文件/demo.mp4\n)，也可点击 `demo.mp4`。',
  });
  assert.equal(
    resolveDeliverable(store, home, id, 'demo.mp4', { messageId: multilinePlainMsg.id, turnId: 'turn-multiline-plain' }).target,
    plainNestedFile,
  );
  assert.equal(
    (await resolveDeliverableWithJobs(store, home, id, 'demo.mp4', jobs, { messageId: multilinePlainMsg.id, turnId: 'turn-multiline-plain' })).target,
    plainNestedFile,
  );

  // 目录名中的 `&` 写成 HTML 实体 `&amp;`：必须准确解码并绑定真实子目录，不得误开根目录副本。
  const ampSpaceDir = join(root, 'A & B');
  mkdirSync(ampSpaceDir, { recursive: true });
  const ampSpaceFile = join(ampSpaceDir, 'demo.mp4');
  writeFileSync(ampSpaceFile, 'amp-space-video');
  const ampSpaceSamples = [
    '见 [查看](<A &amp; B/demo.mp4>)，也可点击 `demo.mp4`。',
    '见 [查看](\n<A &amp; B/demo.mp4>\n)，也可点击 `demo.mp4`。',
    '见 [查看][ref]，也可点击 `demo.mp4`。\n\n[ref]:\n  <A &amp; B/demo.mp4>',
  ];
  for (let index = 0; index < ampSpaceSamples.length; index++) {
    const turnId = `turn-amp-space-${index}`;
    const msg = store.append(id, 'assistant', 'assistant_message', { turnId, content: ampSpaceSamples[index] });
    assert.equal(
      resolveDeliverable(store, home, id, 'demo.mp4', { messageId: msg.id, turnId }).target,
      ampSpaceFile,
      `含空格 &amp; 同步解析样本 ${index} 误开了其他文件`,
    );
    assert.equal(
      (await resolveDeliverableWithJobs(store, home, id, 'demo.mp4', jobs, { messageId: msg.id, turnId })).target,
      ampSpaceFile,
      `含空格 &amp; 异步解析样本 ${index} 误开了其他文件`,
    );
  }

  const ampTightDir = join(root, 'A&B');
  mkdirSync(ampTightDir, { recursive: true });
  const ampTightFile = join(ampTightDir, 'demo.mp4');
  writeFileSync(ampTightFile, 'amp-tight-video');
  const ampTightMsg = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-amp-tight',
    content: '见 [查看](A&amp;B/demo.mp4)，也可点击 `demo.mp4`。',
  });
  assert.equal(
    resolveDeliverable(store, home, id, 'demo.mp4', { messageId: ampTightMsg.id, turnId: 'turn-amp-tight' }).target,
    ampTightFile,
  );
  assert.equal(
    (await resolveDeliverableWithJobs(store, home, id, 'demo.mp4', jobs, { messageId: ampTightMsg.id, turnId: 'turn-amp-tight' })).target,
    ampTightFile,
  );

  // 工作区外含中文、空格、括号的路径：短名必须返回 needs_selection 指向外部完整路径，不得静默打开根目录副本。
  const outsideParent = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-out-')));
  t.after(() => rmSync(outsideParent, { recursive: true, force: true }));
  const outsideDir = join(outsideParent, '个人文件 (归档)');
  mkdirSync(outsideDir, { recursive: true });
  const outsideFile = join(outsideDir, 'demo.mp4');
  writeFileSync(outsideFile, 'outside-real-video');
  const outsideMsg = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-paren-outside',
    content: `外部视频：[打开](<${outsideFile}> "预览")，简称 \`demo.mp4\`。`,
  });
  await assert.rejects(
    resolveDeliverableWithJobs(store, home, id, 'demo.mp4', jobs, { messageId: outsideMsg.id, turnId: 'turn-paren-outside' }),
    error => error instanceof DeliverableError && error.deliverableReason === 'needs_selection'
      && resolve(error.resolvedPath) === resolve(outsideFile),
  );

  // 工作区外含 `&` 的目录且回复中使用换行与 `&amp;` 实体：短名必须指向外部文件而非根目录副本。
  const outsideAmpDir = join(outsideParent, 'A & B');
  mkdirSync(outsideAmpDir, { recursive: true });
  const outsideAmpFile = join(outsideAmpDir, 'demo.mp4');
  writeFileSync(outsideAmpFile, 'outside-amp-video');
  const outsideAmpMsg = store.append(id, 'assistant', 'assistant_message', {
    turnId: 'turn-amp-outside',
    content: `外部视频：[打开](\n<${outsideAmpFile.replaceAll('&', '&amp;')}>\n)，简称 \`demo.mp4\`。`,
  });
  await assert.rejects(
    resolveDeliverableWithJobs(store, home, id, 'demo.mp4', jobs, { messageId: outsideAmpMsg.id, turnId: 'turn-amp-outside' }),
    error => error instanceof DeliverableError && error.deliverableReason === 'needs_selection'
      && resolve(error.resolvedPath) === resolve(outsideAmpFile),
  );

  // Windows 盘符 + 中文 + 空格 + 括号/实体 `&amp;` + 换行 + 反斜线 + 标题：提取结果不得丢失反斜线或截断。
  assert.deepEqual(
    extractMessageFileTargets('[查看](<E:\\个人文件 (归档)\\demo.mp4> "预览")，简称 `demo.mp4`', 'demo.mp4', true),
    { status: 'found', path: 'E:\\个人文件 (归档)\\demo.mp4' },
  );
  assert.deepEqual(
    extractMessageFileTargets('[查看](\n<E:\\A &amp; B\\demo.mp4>\n)，简称 `demo.mp4`', 'demo.mp4', true),
    { status: 'found', path: 'E:\\A & B\\demo.mp4' },
  );
});

test('根路径导出 Excel 撤销删除后，产物列表携带 source=catalog 可定位历史版本并完整还原', async t => {
  const { root, home, store, id } = fixture(t);
  const snapshots = new Snapshots(store, home);
  const fileName = '销售汇总表.xlsx';
  const original = Buffer.from('excel-binary-content-v1');
  const snap = snapshots.write(id, 'turn-export', root, fileName, original);
  assert.ok(snap.id);
  // 模拟在「变更」中撤销新建文件：物理文件被删除，但快照记录与内容副本仍保留。
  const reverted = snapshots.revert(snap.id, false);
  assert.equal(reverted.reverted, true);

  const catalog = sessionFiles(store, home, id);
  const deletedEntry = catalog.deleted.find(item => item.path === fileName);
  assert.ok(deletedEntry, '撤销后的根目录 Excel 应出现在 deleted 列表且为裸文件名');

  // 无 source=catalog 的聊天裸名引用仍保持原有 unresolved 行为，不放宽聊天引用校验。
  assert.throws(
    () => resolveDeliverable(store, home, id, fileName),
    error => error instanceof DeliverableError && error.deliverableReason === 'unresolved',
  );

  // 来自产物列表的精确路径（含根目录裸文件名）应返回 missing + hasHistoryHint=true。
  assert.throws(
    () => resolveDeliverable(store, home, id, fileName, { source: 'catalog' }),
    error => error instanceof DeliverableError
      && error.code === 40401
      && error.deliverableReason === 'missing'
      && error.hasHistoryHint === true
      && error.resolvedPath === fileName,
  );
  const jobs = new DatabaseJobs(home);
  try {
    await assert.rejects(
      resolveDeliverableWithJobs(store, home, id, fileName, jobs, { source: 'catalog' }),
      error => error instanceof DeliverableError
        && error.code === 40401
        && error.deliverableReason === 'missing'
        && error.hasHistoryHint === true,
    );
  } finally {
    await jobs.close();
  }

  // 确认历史版本列表可读且能完整还原原 Excel 字节。
  const history = fileVersions(store, home, id, fileName);
  assert.equal(history.missing, true);
  const restorable = history.items.find(item => item.version);
  assert.ok(restorable?.version, '已撤销导出的 Excel 应存在可找回的历史副本');
  const restored = await readVersion(store, home, id, fileName, restorable.version);
  assert.deepEqual(restored.bytes, original);

  // 无工作区（exports/<sessionId> 根目录）场景同样应通过 source=catalog 正常返回 missing + hasHistoryHint=true。
  const personalSession = store.createSession({ workspaceId: 'personal' });
  const exportsDir = join(home, 'exports', personalSession.id);
  mkdirSync(exportsDir, { recursive: true });
  const personalSnapshots = new Snapshots(store, home);
  const personalSnap = personalSnapshots.write(
    personalSession.id, 'turn-export-p', null, fileName, original, undefined, false, undefined, { personalExport: true },
  );
  personalSnapshots.revert(personalSnap.id, false);
  assert.throws(
    () => resolveDeliverable(store, home, personalSession.id, fileName, { source: 'catalog' }),
    error => error instanceof DeliverableError
      && error.code === 40401
      && error.deliverableReason === 'missing'
      && error.hasHistoryHint === true,
  );
});
