import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { inspectDeliverable, resolveDeliverable } from '../src/runtime/deliverables.ts';
import { DatabaseJobs } from '../src/storage/database-jobs.ts';
import { sessionFiles } from '../src/storage/session-files.ts';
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
  assert.deepEqual(info, { path, name, bytes: 5, modified: file(path).stat.mtimeMs });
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
