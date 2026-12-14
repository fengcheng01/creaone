import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import ExcelJS from 'exceljs';
import { Store } from '../src/storage/db.ts';
import { Snapshots } from '../src/storage/snapshots.ts';
import { fileVersions, compareVersion, readVersion } from '../src/storage/file-versions.ts';
import { versionStorage } from '../src/storage/version-storage.ts';
import { versionMove } from '../src/storage/file-moves.ts';
import { sessionFiles } from '../src/storage/session-files.ts';

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-history-')));
  const home = join(root, '.runtime');
  const store = new Store(home);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const workspace = store.createWorkspace({ name: '项目', kind: 'coding', rootPath: root });
  const { id } = store.createSession({ workspaceId: workspace.id });
  const snapshots = new Snapshots(store, home);
  let turn = 0;
  return { root, home, store, id, snapshots,
    write: (path, bytes) => snapshots.write(id, 'turn' + (++turn), root, path, bytes),
    stats: input => versionStorage(store, home, id, { action: 'preview', ...input }),
    history: path => fileVersions(store, home, id, path),
    move: input => versionMove(store, home, id, input)
  };
}

test('按文件保留最近版本和宽限期，去重统计，旧计划失效，清理后撤销仍可用', t => {
  const { root, home, store, id, write, stats, snapshots } = fixture(t);
  const first = write('x.bin', Buffer.from('abc'));
  write('x.bin', Buffer.from('wxyz'));
  write('y.bin', Buffer.from('wxyz'));
  assert.equal(stats().contents, 7);
  assert.equal(stats().backups, 3);
  assert.equal(stats().eligible, 0);
  assert.equal(stats({ keep: 1, days: 7 }).eligible, 0);
  store.run("UPDATE file_snapshots SET created_at='2020-01-01T00:00:00Z' WHERE id=?", first.id);
  const draft = stats({ action: 'save', keep: 1, days: 7 });
  assert.equal(draft.reclaimable, 3);
  assert.equal(stats().keep, 1);
  const another = write('other.bin', Buffer.from('abc'));
  assert.throws(() => stats({ action: 'clean', plan: draft.plan }), { code: 40901 });
  const latest = write('other.bin', Buffer.from('v2'));
  store.run("UPDATE file_snapshots SET created_at='2020-01-01T00:00:00Z' WHERE id=?", another.id);
  const preview = stats();
  assert.equal(preview.eligible, 1);
  assert.deepEqual(preview.affected, ['other.bin', 'x.bin']);
  assert.equal(preview.protectedBytes, 12);
  const result = stats({ action: 'clean', plan: preview.plan });
  assert.equal(result.released, 3);
  assert.equal(result.eligible, 0);
  assert.equal(result.contents, 6);
  assert.equal(existsSync(join(home, 'version-content', id, first.afterHash + '.bin')), false);
  assert.equal(readFileSync(join(root, 'other.bin'), 'utf8'), 'v2');
  snapshots.revert(latest.id, false);
  assert.equal(readFileSync(join(root, 'other.bin'), 'utf8'), 'abc');
});

test('回收已撤销的过期写前副本后不再展示缺失的版本操作', t => {
  const { root, store, write, stats, snapshots, history } = fixture(t);
  writeFileSync(join(root, 'a.md'), '外部原稿');
  const reverted = write('a.md', '临时内容');
  snapshots.revert(reverted.id, false);
  write('a.md', '新内容');
  store.run("UPDATE file_snapshots SET created_at='2021-01-01T00:00:00Z' WHERE id=?", reverted.id);
  const preview = stats({ keep: 1 });
  assert.equal(preview.eligible, 1);
  const result = stats({ action: 'clean', keep: 1, plan: preview.plan });
  assert.equal(result.released, Buffer.byteLength('外部原稿'));
  const list = history('a.md').items;
  assert.equal(list.find(item => item.id === reverted.id).version, undefined);
  assert.ok(list.some(item => item.version?.startsWith('patch:')));
  assert.equal(readFileSync(join(root, 'a.md'), 'utf8'), '新内容');
});

test('清理保护待核对写入，拒绝链接副本并保留项目文件', t => {
  const { root, home, id, store, write, stats } = fixture(t);
  const first = write('x.bin', Buffer.from('abc'));
  write('x.bin', Buffer.from('xyz'));
  store.run('UPDATE file_writes SET needs_review=1 WHERE id=?', first.id);
  assert.equal(stats({ keep: 1 }).eligible, 0);
  store.run('UPDATE file_writes SET needs_review=0 WHERE id=?', first.id);
  const { plan } = stats({ keep: 1 });
  linkSync(join(home, 'version-content', id, first.afterHash + '.bin'), join(root, 'copy.bin'));
  assert.equal(stats({ keep: 1 }).incomplete, true);
  assert.throws(() => stats({ action: 'clean', keep: 1, plan }), { code: 40901 });
  assert.equal(readFileSync(join(root, 'copy.bin'), 'utf8'), 'abc');
});

test('对同内容副本只提供候选，确认后追踪多次移动，解除后旧关联失效', async t => {
  const { root, home, store, id, write, move, history } = fixture(t);
  const path = '说明.md';
  const destination = join('归档', '新版.md');
  write(path, '旧内容');
  write(path, '新内容');
  mkdirSync(join(root, '归档'));
  renameSync(join(root, path), join(root, destination));
  writeFileSync(join(root, 'copy.md'), '新内容');
  const found = await move({ path, action: 'search' });
  assert.deepEqual(found.candidates.sort(), [destination, 'copy.md'].sort());
  assert.equal(history(destination).items.length, 0);
  const checked = await move({ path, destination, action: 'check' });
  assert.equal(checked.matched, true);
  writeFileSync(join(root, destination), '已修改');
  await assert.rejects(move({ path, destination, action: 'link', digest: checked.digest }), { code: 40901 });
  const next = await move({ path, destination, action: 'check' });
  assert.equal(next.matched, false);
  await move({ path, destination, action: 'link', digest: next.digest });
  assert.equal(history(path).movedTo, destination);
  const old = history(destination).items.at(-1);
  assert.equal(old.origin, path);
  assert.match((await compareVersion(store, home, id, destination, old.version)).diff, /旧内容/);
  assert.equal(sessionFiles(store, home, id).deleted.length, 0);
  const final = '改名.md';
  renameSync(join(root, destination), join(root, final));
  await move({ path: destination, destination: final, action: 'link', digest: next.digest });
  assert.equal(history(final).origins.length, 2);
  assert.equal((await readVersion(store, home, id, final, old.version)).bytes.toString(), '旧内容');
  await assert.rejects(readVersion(store, home, id, destination, old.version), { code: 40401 });
  await move({ path, destination: final, action: 'unlink' });
  await assert.rejects(readVersion(store, home, id, final, old.version), { code: 40401 });
  assert.equal(history(path).items.length, 2);
  assert.equal(readFileSync(join(root, final), 'utf8'), '已修改');
});

test('关联拒绝跨目录、错误扩展名、未删除原件和跨会话的版本读取', async t => {
  const { root, home, store, id, write, move } = fixture(t);
  write('a.md', 'data');
  const link = { path: 'a.md', destination: 'b.md', action: 'check' };
  await assert.rejects(move(link), { code: 40901 });
  renameSync(join(root, 'a.md'), join(root, 'b.md'));
  await assert.rejects(move({ ...link, destination: '../out.md' }), { code: 40301 });
  await assert.rejects(move({ ...link, destination: 'other.exe' }), { code: 40001 });
  const { digest } = await move(link);
  await move({ ...link, digest, action: 'link' });
  const other = store.createSession({ workspaceId: store.session(id).workspaceId });
  const item = fileVersions(store, home, id, 'b.md').items[0];
  await assert.rejects(readVersion(store, home, other.id, 'b.md', item.version), { code: 40401 });
  store.deleteSession(id);
  assert.equal(store.get('SELECT count(*) AS n FROM file_moves').n, 0);
});

test('Excel 直接互比识别新增移除表、类型、公式、空值和稀疏坐标，忽略样式', async t => {
  const { root, home, store, id, write, history } = fixture(t);
  const workbook = async changed => {
    const book = new ExcelJS.Workbook();
    const sheet = book.addWorksheet('销售');
    sheet.getCell('A1').value = changed ? '1' : 1;
    sheet.getCell('B3').value = { formula: changed ? '1+2' : '2+1', result: 3 };
    sheet.getCell('C7').value = changed ? false : null;
    sheet.getCell('AA120').value = changed ? null : 0;
    book.addWorksheet(changed ? '本月' : '上月').getCell('A1').value = '汇总';
    const same = book.addWorksheet('说明').getCell('B1');
    same.value = '不变';
    same.font = { bold: changed };
    return Buffer.from(await book.xlsx.writeBuffer());
  };
  const name = '数字.xlsx';
  write(name, await workbook(false));
  write(name, await workbook(true));
  const [to, from] = history(name).items;
  rmSync(join(root, name));
  const result = await compareVersion(store, home, id, name, to.version, from.version);
  assert.deepEqual(result.sheets.map(row => row.status), ['changed', 'removed', 'same', 'added']);
  const { cells } = result.sheets[0];
  assert.deepEqual(cells.map(c => c.address), ['A1', 'B3', 'C7', 'AA120']);
  assert.equal(cells[1].after, '=1+2 → 3');
  assert.equal(cells[2].before, null);
  assert.equal(cells[3].before, '0');
});

test('Excel 差异限制返回条数，损坏工作簿仍可比较摘要', async t => {
  const { home, store, id, write, history } = fixture(t);
  const name = 'large.xlsx';
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('表');
  sheet.addRow(['value']);
  write(name, Buffer.from(await book.xlsx.writeBuffer()));
  const first = history(name).items[0].version;
  for (let i = 0; i < 501; i++) sheet.addRow([i]);
  write(name, Buffer.from(await book.xlsx.writeBuffer()));
  const result = await compareVersion(store, home, id, name, first);
  assert.equal(result.sheets[0].count, 501);
  assert.equal(result.sheets[0].cells.length, 100);
  write(name, Buffer.from('bad zip'));
  assert.ok((await compareVersion(store, home, id, name, first)).excelNotice);
});
