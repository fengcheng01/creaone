import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import ExcelJS from 'exceljs';
import { Store } from '../src/storage/db.ts';
import { Snapshots } from '../src/storage/snapshots.ts';
import { fileVersions, compareVersion, exportVersionDiffCsv, readVersion } from '../src/storage/file-versions.ts';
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

test('Excel 流式比较保留外部超链接地址差异', async t => {
  const { home, store, id, write, history } = fixture(t);
  const name = '链接.xlsx';
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('链接');
  sheet.getCell('A1').value = { text: '文档', hyperlink: 'https://example.test/old?a=1&b=2' };
  write(name, Buffer.from(await book.xlsx.writeBuffer()));
  const version = history(name).items[0].version;
  sheet.getCell('A1').value = { text: '文档', hyperlink: 'https://example.test/new' };
  write(name, Buffer.from(await book.xlsx.writeBuffer()));
  const result = await compareVersion(store, home, id, name, version);
  assert.equal(result.sheets[0].count, 1);
  assert.match(result.workbook.cells[0].before, /example\.test\/new/);
  assert.match(result.workbook.cells[0].after, /example\.test\/old\?a=1&b=2/);
});

test('跨会话汇总历史副本，按文件清理并保留配额与清理记录', t => {
  const { root, home, store, id, write, snapshots } = fixture(t);
  const other = store.createSession({ workspaceId: store.session(id).workspaceId }).id;
  const firstX = write('x.bin', Buffer.from('abc'));
  write('x.bin', Buffer.from('xyz'));
  const firstY = snapshots.write(other, 'other-1', root, 'y.bin', Buffer.from('def'));
  snapshots.write(other, 'other-2', root, 'y.bin', Buffer.from('ghi'));
  store.run('UPDATE file_snapshots SET created_at=? WHERE id IN (?,?)', '2020-01-01T00:00:00Z', firstX.id, firstY.id);
  store.run('INSERT OR REPLACE INTO version_retention VALUES(?,1,0)', id);
  store.run('INSERT OR REPLACE INTO version_retention VALUES(?,1,0)', other);
  const overview = versionStorage(store, home, id, { action: 'preview', scope: 'all' });
  assert.equal(overview.scope, 'all');
  assert.equal(overview.sessions.length, 2);
  assert.equal(overview.eligible, 2);
  assert.deepEqual(overview.files.map(file => file.path).sort(), ['x.bin', 'y.bin']);
  const selection = [{ sessionId: id, path: 'x.bin' }];
  const selected = versionStorage(store, home, id, { action: 'preview', scope: 'all', selection });
  assert.equal(selected.eligible, 1);
  assert.deepEqual(selected.selection, selection);
  const cleaned = versionStorage(store, home, id, {
    action: 'clean', scope: 'all', selection, plan: selected.plan,
  });
  assert.equal(cleaned.removed, 1);
  assert.equal(cleaned.released, 3);
  assert.equal(cleaned.eligible, 1);
  assert.equal(cleaned.cleanup[0].scope, 'all');
  assert.equal(cleaned.cleanup[0].copies, 1);
  assert.ok(cleaned.cleanup[0].files.some(file => file.endsWith('/ x.bin')));
  assert.equal(existsSync(join(home, 'version-content', id, firstX.afterHash + '.bin')), false);
  assert.equal(existsSync(join(home, 'version-content', other, firstY.afterHash + '.bin')), true);
  const saved = versionStorage(store, home, id, { action: 'save', scope: 'all', quotaBytes: 1024 });
  assert.equal(saved.quotaBytes, 1024);
  assert.equal(versionStorage(store, home, other, { action: 'preview', scope: 'all' }).quotaBytes, 1024);
  assert.equal(versionStorage(store, home, id, { action: 'preview' }).cleanup.length, 0);
});

test('定时保留策略持久化并可由调度器清理跨会话过期副本', t => {
  const { root, home, store, id, write, snapshots } = fixture(t);
  const other = store.createSession({ workspaceId: store.session(id).workspaceId }).id;
  const firstX = write('x.bin', Buffer.from('abc'));
  write('x.bin', Buffer.from('xyz'));
  const firstY = snapshots.write(other, 'other-1', root, 'y.bin', Buffer.from('def'));
  snapshots.write(other, 'other-2', root, 'y.bin', Buffer.from('ghi'));
  store.run('UPDATE file_snapshots SET created_at=? WHERE id IN (?,?)', '2020-01-01T00:00:00Z', firstX.id, firstY.id);
  store.run('INSERT OR REPLACE INTO version_retention VALUES(?,1,0)', id);
  store.run('INSERT OR REPLACE INTO version_retention VALUES(?,1,0)', other);
  const before = versionStorage(store, home, id, { action: 'preview', scope: 'all' });
  assert.equal(before.reminder.needed, true);
  assert.equal(before.reminder.kind, 'eligible');
  assert.equal(before.schedule.enabled, false);
  const configured = versionStorage(store, home, id, {
    action: 'schedule', scope: 'all',
    schedule: { enabled: true, intervalHours: 24, quotaOnly: false, notify: true },
  });
  assert.equal(configured.schedule.enabled, true);
  assert.equal(configured.schedule.intervalHours, 24);
  assert.equal(configured.schedule.notify, true);
  assert.ok(Date.parse(configured.schedule.nextRunAt) > Date.now());
  const result = versionStorage(store, home, id, { action: 'run', scope: 'all', runTrigger: 'schedule' });
  assert.equal(result.removed, 2);
  assert.equal(result.released, 6);
  assert.equal(result.schedule.lastResult.status, 'cleaned');
  assert.equal(result.schedule.lastResult.trigger, 'schedule');
  assert.equal(result.cleanup[0].trigger, 'system');
  assert.equal(result.cleanup[0].copies, 2);
  assert.equal(existsSync(join(home, 'version-content', id, firstX.afterHash + '.bin')), false);
  assert.equal(existsSync(join(home, 'version-content', other, firstY.afterHash + '.bin')), false);
  const empty = versionStorage(store, home, id, { action: 'run', scope: 'all', runTrigger: 'schedule' });
  assert.equal(empty.removed, 0);
  assert.equal(empty.schedule.lastResult.status, 'empty');
});

test('仅超额定时清理在配额内不删除，配额降低后按策略释放', t => {
  const { root, home, store, id, write } = fixture(t);
  const first = write('quota.bin', Buffer.from('abc'));
  write('quota.bin', Buffer.from('new'));
  store.run('UPDATE file_snapshots SET created_at=? WHERE id=?', '2020-01-01T00:00:00Z', first.id);
  store.run('INSERT OR REPLACE INTO version_retention VALUES(?,1,0)', id);
  versionStorage(store, home, id, { action: 'save', scope: 'all', quotaBytes: 1024 });
  versionStorage(store, home, id, {
    action: 'schedule', scope: 'all',
    schedule: { enabled: true, intervalHours: 12, quotaOnly: true, notify: false },
  });
  const within = versionStorage(store, home, id, { action: 'run', scope: 'all', runTrigger: 'schedule' });
  assert.equal(within.removed, 0);
  assert.equal(within.schedule.lastResult.status, 'within-quota');
  assert.ok(existsSync(join(home, 'version-content', id, first.afterHash + '.bin')));
  versionStorage(store, home, id, { action: 'save', scope: 'all', quotaBytes: 1 });
  const cleaned = versionStorage(store, home, id, { action: 'run', scope: 'all', runTrigger: 'schedule' });
  assert.equal(cleaned.removed, 1);
  assert.equal(cleaned.schedule.lastResult.status, 'cleaned');
  assert.equal(cleaned.schedule.notify, false);
});

test('Excel 按工作表分页读取并导出含公式保护与多行内容的差异 CSV', async t => {
  const { root, home, store, id, write, history } = fixture(t);
  const name = '分页.xlsx';
  const book = new ExcelJS.Workbook();
  const first = book.addWorksheet('甲');
  const second = book.addWorksheet('乙');
  first.getCell('A1').value = '基准';
  second.getCell('A1').value = '基准';
  write(name, Buffer.from(await book.xlsx.writeBuffer()));
  const version = history(name).items[0].version;
  for (let i = 0; i < 230; i++) first.getCell(i + 2, 1).value = i;
  for (let i = 0; i < 130; i++) second.getCell(i + 2, 1).value = i;
  second.getCell('C1').value = { formula: '1+2', result: 3 };
  second.getCell('D1').value = '说明\n第二行';
  write(name, Buffer.from(await book.xlsx.writeBuffer()));
  const initial = await compareVersion(store, home, id, name, version);
  assert.equal(initial.workbook.sheet, '甲');
  assert.equal(initial.workbook.page, 0);
  assert.equal(initial.workbook.pages, 3);
  assert.equal(initial.workbook.cells.length, 100);
  const page = await compareVersion(store, home, id, name, version, undefined, undefined,
    { sheet: '乙', page: 1, pageSize: 50 });
  assert.equal(page.workbook.sheet, '乙');
  assert.equal(page.workbook.page, 1);
  assert.equal(page.workbook.pages, 3);
  assert.equal(page.workbook.cells.length, 50);
  assert.equal(page.workbook.cells[0].address, 'A50');
  assert.equal(store.get('SELECT count(*) AS n FROM version_excel_diff').n, 1);
  const csv = await exportVersionDiffCsv(store, home, id, name, version, undefined,
    { currentHash: page.currentHash, versionHash: page.versionHash }, undefined, '乙');
  assert.equal((csv.csv.match(/\r\n/gu) ?? []).length, 133);
  assert.match(csv.csv, /"'=1\+2/);
  assert.match(csv.csv, /说明\\n第二行/);
  assert.equal(csv.truncated, false);
  assert.equal(csv.rows, 132);
  const byAddress = await exportVersionDiffCsv(store, home, id, name, version, undefined,
    { currentHash: page.currentHash, versionHash: page.versionHash }, undefined,
    { sheet: '乙', query: 'a131', fields: ['address'] });
  assert.equal(byAddress.rows, 1);
  assert.equal((byAddress.csv.match(/\r\n/gu) ?? []).length, 2);
  assert.match(byAddress.csv, /"乙","A131",/);
  const byValue = await exportVersionDiffCsv(store, home, id, name, version, undefined,
    { currentHash: page.currentHash, versionHash: page.versionHash }, undefined,
    { sheet: '乙', query: '说明', fields: ['before'] });
  assert.equal(byValue.rows, 1);
  assert.match(byValue.csv, /"D1"/);
  assert.match(byValue.csv, /说明\\n第二行/);
  const none = await exportVersionDiffCsv(store, home, id, name, version, undefined,
    { currentHash: page.currentHash, versionHash: page.versionHash }, undefined,
    { sheet: '乙', query: '不会命中', fields: ['before'] });
  assert.equal(none.rows, 0);
  assert.equal(none.csv, '\uFEFF工作表,单元格,原值,新值\r\n');
  await assert.rejects(exportVersionDiffCsv(store, home, id, name, version, undefined,
    { currentHash: page.currentHash, versionHash: page.versionHash }, undefined, { sheet: '不存在' }), { code: 40901 });
});

test('超过旧 8 MiB 上限的 Excel 工作簿仍流式比较并读取末页', async t => {
  const { home, store, id, write, history } = fixture(t);
  const name = '超大.xlsx';
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('大表');
  sheet.addRow(['基准']);
  write(name, Buffer.from(await book.xlsx.writeBuffer()));
  const version = history(name).items[0].version;
  for (let i = 0; i < 25_000; i++) sheet.addRow([randomBytes(375).toString('base64')]);
  const bytes = Buffer.from(await book.xlsx.writeBuffer());
  assert.ok(bytes.length > 8 * 1024 * 1024);
  write(name, bytes);
  const result = await compareVersion(store, home, id, name, version);
  assert.equal(result.sheets[0].count, 25_000);
  assert.equal(result.workbook.pages, 250);
  assert.equal(result.workbook.cells.length, 100);
  const last = await compareVersion(store, home, id, name, version, undefined, undefined, { page: 249 });
  assert.equal(last.workbook.page, 249);
  assert.equal(last.workbook.cells.length, 100);
  assert.equal(last.workbook.cells[0].address, 'A24902');
  store.deleteSession(id);
  assert.equal(store.get('SELECT count(*) AS n FROM version_excel_diff').n, 0);
});
