import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import ExcelJS from 'exceljs';
import { Store } from '../src/storage/db.ts';
import { Snapshots } from '../src/storage/snapshots.ts';
import { fileVersions, compareVersion, exportVersionDiffCsv, readVersion } from '../src/storage/file-versions.ts';
import {
  missedVersionScheduleCount, nextVersionScheduleRun, recordVersionReminder,
  versionScheduleMaxRetries, versionScheduleRetryDelay, versionScheduleTiming, versionStorage, versionStorageReminder,
} from '../src/storage/version-storage.ts';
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

test('批量关联只匹配相同内容和扩展名，拒绝重复目标，文件变化时整批回滚', async t => {
  const { root, store, move, write, history } = fixture(t);
  for (const path of ['a.md', 'b.md']) {
    write(path, '相同');
    renameSync(join(root, path), join(root, 'new-' + path));
  }
  writeFileSync(join(root, 'other.txt'), '相同');
  const scan = { action: 'scan', paths: ['a.md', 'b.md', '无历史.md', '../越界.md'] };
  const { preview, limited } = await move(scan);
  assert.equal(limited, false);
  for (const row of preview.slice(0, 2)) {
    assert.deepEqual(row.choices.map(item => item.destination).sort(), ['new-a.md', 'new-b.md']);
  }
  assert.match(preview[2].issue, /历史版本/u);
  assert.match(preview[3].issue, /只能访问/u);
  assert.equal(history('new-a.md').items.length, 0);
  const link = (index, target) => ({ path: preview[index].path,
    ...preview[index].choices.find(item => item.destination === target) });
  const links = [link(0, 'new-a.md'), link(1, 'new-b.md')];
  const batch = { action: 'linkBatch', links };
  await assert.rejects(move({ ...batch, links: [links[0], link(1, 'new-a.md')] }), /只能关联一次/u);
  await assert.rejects(move({ ...batch, links: [{ ...links[0], destination: '../outside.md' }] }), { code: 40301 });
  await assert.rejects(move({ ...batch, links: [{ ...links[0], destination: 'new-b.md' }] }), { code: 40901 });
  writeFileSync(join(root, 'new-b.md'), '改变');
  await assert.rejects(move(batch), { code: 40901 });
  assert.equal(store.get('SELECT count(*) AS n FROM file_moves').n, 0);
  assert.equal(history('new-a.md').items.length, 0);
  writeFileSync(join(root, 'new-b.md'), '相同');
  assert.equal((await move(batch)).linked, 2);
  assert.equal(history('new-b.md').items[0].origin, 'b.md');
  await assert.rejects(move(batch), { code: 40901 });
  assert.equal(readFileSync(join(root, 'new-a.md'), 'utf8'), '相同');
  assert.equal(existsSync(join(root, 'a.md')), false);
});

test('批量预览标明独立历史和已有关联，旧路径复现、历史改变或跨会话不能沿用预览', async t => {
  const { root, store, home, id, move, write } = fixture(t);
  write('独立.md', '正文');
  const mention = store.db.prepare("INSERT INTO file_sources VALUES(?,?,'mention',?,?,?,'','2099-01-01T00:00:00.000Z')");
  for (let i = 1; i <= 201; i++) mention.run(id, i, join(root, '独立.md'), 'm' + i, 'r' + i);
  assert.ok(fileVersions(store, home, id, '独立.md').items.every(item => item.source === 'mention'));
  write('已关联.md', '正文');
  renameSync(join(root, '已关联.md'), join(root, '占用.md'));
  const old = { path: '已关联.md', destination: '占用.md' };
  const { digest } = await move({ action: 'check', ...old });
  await move({ action: 'link', ...old, digest });
  write('旧.md', '正文');
  renameSync(join(root, '旧.md'), join(root, '新.md'));
  const { preview: [row] } = await move({ action: 'scan', paths: ['旧.md'] });
  const choice = destination => row.choices.find(item => item.destination === destination);
  assert.match(choice('独立.md').conflict, /独立历史/u);
  assert.match(choice('占用.md').conflict, /已有其他关联/u);
  assert.equal(choice('占用.md').plan, undefined);
  const batch = { action: 'linkBatch', links: [{ path: row.path, ...choice('新.md') }] };
  const other = store.createSession({ workspaceId: store.session(id).workspaceId });
  await assert.rejects(versionMove(store, home, other.id, batch), { code: 40401 });
  write('旧.md', '正文');
  await assert.rejects(move(batch), { code: 40901 });
  rmSync(join(root, '旧.md'));
  await assert.rejects(move(batch), { code: 40901 });
});

test('批量查找跳过隐藏文件和依赖目录，标明截断，确认时拒绝新出现的 Git 历史', async t => {
  const { root, store, id, move, write } = fixture(t);
  write('old.md', 'sample');
  renameSync(join(root, 'old.md'), join(root, 'new.md'));
  mkdirSync(join(root, 'node_modules'));
  writeFileSync(join(root, 'node_modules', 'other.md'), 'sample');
  writeFileSync(join(root, '.other.md'), 'sample');
  const scan = { action: 'scan', paths: ['old.md'] };
  const { preview: [row] } = await move(scan);
  assert.deepEqual(row.choices.map(item => item.destination), ['new.md']);
  store.run(`INSERT INTO git_checkpoints(id,session_id,turn_id,harness_id,repo_root,before_ref,before_tree,
    after_tree,files_json,created_at) VALUES('commit',?,'turn-git','native',?,'ref','before','after',?,?)`,
    id, root, JSON.stringify([{ filePath: 'new.md', isNew: true }]), new Date().toISOString());
  const batch = { action: 'linkBatch', links: [{ path: row.path, ...row.choices[0] }] };
  await assert.rejects(move(batch), /独立历史/u);
  for (let n = 0; n < 12; n++) writeFileSync(join(root, n + '.md'), 'sample');
  const result = await move(scan);
  assert.equal(result.limited, true);
  assert.equal(result.preview[0].choices.length, 12);
  assert.equal(store.get('SELECT count(*) AS n FROM file_moves').n, 0);
});

test('连续改名按确认顺序保存当时的目标，解除中间关联不会改写其他记录', async t => {
  const { root, home, store, move, write, history } = fixture(t);
  write('甲.md', '内容');
  for (const [path, destination] of [['甲.md', '乙.md'], ['乙.md', '丙.md'], ['丙.md', '丁.md']]) {
    renameSync(join(root, path), join(root, destination));
    const { preview } = await move({ action: 'scan', paths: [path] });
    assert.equal(preview[0].choices[0].destination, destination);
    await move({ action: 'linkBatch', links: [{ path, ...preview[0].choices[0] }] });
  }
  const timeline = () => history('丁.md').moves.map(item => [item.origin, item.linkedTo]);
  assert.deepEqual(timeline(), [['甲.md', '乙.md'], ['乙.md', '丙.md'], ['丙.md', '丁.md']]);
  await move({ action: 'unlink', path: '乙.md', destination: '丁.md' });
  assert.deepEqual(timeline(), [['甲.md', '乙.md'], ['丙.md', '丁.md']]);
  store.db.exec('ALTER TABLE file_moves DROP COLUMN linked_to');
  const migrated = new Store(home);
  migrated.close();
  assert.deepEqual(timeline()[0], ['甲.md', undefined]);
  assert.equal(history('丁.md').items[0].origin, '甲.md');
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

test('每日定时按 IANA 时区计算下一次执行并处理夏令时跳变', () => {
  const base = Date.parse('2026-12-14T00:00:00.000Z');
  const interval = {
    enabled: true, mode: 'interval', intervalHours: 24, dailyTime: '03:00', timeZone: 'UTC',
  };
  assert.equal(nextVersionScheduleRun({ ...interval, enabled: false }, base), null);
  assert.equal(nextVersionScheduleRun(interval, base), '2026-12-15T00:00:00.000Z');
  const daily = { ...interval, mode: 'daily', dailyTime: '09:30' };
  assert.equal(nextVersionScheduleRun({ ...daily, timeZone: 'Asia/Shanghai' }, base),
    '2026-12-14T01:30:00.000Z');
  assert.equal(nextVersionScheduleRun({ ...daily, timeZone: 'Asia/Shanghai' }, Date.parse('2026-12-14T02:00:00.000Z')),
    '2026-12-15T01:30:00.000Z');
  assert.equal(nextVersionScheduleRun({ ...daily, timeZone: 'Asia/Tokyo' }, base),
    '2026-12-14T00:30:00.000Z');
  assert.equal(nextVersionScheduleRun({ ...daily, timeZone: 'America/New_York' }, base),
    '2026-12-14T14:30:00.000Z');
  // 2026-03-08 纽约 02:30 不存在，应顺延到跳变后的首个有效时刻 03:00。
  assert.equal(nextVersionScheduleRun({
    ...interval, mode: 'daily', dailyTime: '02:30', timeZone: 'America/New_York',
  }, Date.parse('2026-03-08T05:00:00.000Z')), '2026-03-08T07:00:00.000Z');
  // 2026-11-01 纽约 01:30 出现两次，依次覆盖第一次、第二次和次日。
  const fallback = { ...interval, mode: 'daily', dailyTime: '01:30', timeZone: 'America/New_York' };
  assert.equal(nextVersionScheduleRun(fallback, Date.parse('2026-11-01T04:00:00.000Z')),
    '2026-11-01T05:30:00.000Z');
  assert.equal(nextVersionScheduleRun(fallback, Date.parse('2026-11-01T05:45:00.000Z')),
    '2026-11-01T06:30:00.000Z');
  assert.equal(nextVersionScheduleRun(fallback, Date.parse('2026-11-01T06:45:00.000Z')),
    '2026-11-02T06:30:00.000Z');
  assert.equal(nextVersionScheduleRun({ ...daily, dailyTime: '25:00' }, base), null);
});

test('每日定时策略校验时区和时刻并在只改提醒时保留下次执行时间', t => {
  const { home, store, id } = fixture(t);
  const policy = {
    enabled: true, mode: 'daily', intervalHours: 24, dailyTime: '09:30',
    timeZone: 'Asia/Shanghai', quotaOnly: false, notify: true,
  };
  assert.throws(() => versionStorage(store, home, id, {
    action: 'schedule', scope: 'all', schedule: { ...policy, timeZone: 'Mars/Olympus' },
  }), { code: 40001 });
  assert.throws(() => versionStorage(store, home, id, {
    action: 'schedule', scope: 'all', schedule: { ...policy, dailyTime: '25:00' },
  }), { code: 40001 });
  const saved = versionStorage(store, home, id, { action: 'schedule', scope: 'all', schedule: policy });
  assert.equal(saved.schedule.mode, 'daily');
  assert.equal(saved.schedule.dailyTime, '09:30');
  assert.equal(saved.schedule.timeZone, 'Asia/Shanghai');
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai', hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date(saved.schedule.nextRunAt)).map(part => [part.type, part.value]));
  assert.equal(parts.hour, '09');
  assert.equal(parts.minute, '30');
  const unchanged = versionStorage(store, home, id, {
    action: 'schedule', scope: 'all', schedule: { ...policy, notify: false },
  });
  assert.equal(unchanged.schedule.nextRunAt, saved.schedule.nextRunAt);
  assert.equal(versionStorage(store, home, id, { action: 'preview', scope: 'all' }).schedule.dailyTime, '09:30');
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

test('到期计划只补跑一次并记录错过次数和手动执行历史', t => {
  const { home, store, id } = fixture(t);
  const policy = {
    enabled: true, mode: 'interval', intervalHours: 12, dailyTime: '03:00',
    timeZone: 'Asia/Shanghai', quotaOnly: false, notify: false,
  };
  const configured = versionStorage(store, home, id, { action: 'schedule', scope: 'all', schedule: policy });
  assert.equal(configured.schedule.history.length, 0);
  const now = Date.now();
  const due = now - 25 * 60 * 60 * 1000;
  assert.equal(missedVersionScheduleCount(configured.schedule, due, now), 3);
  assert.deepEqual(versionScheduleTiming(configured.schedule, new Date(due).toISOString(), now), {
    scheduledFor: new Date(due).toISOString(), catchUp: true, missedCount: 3,
  });
  const caughtUp = versionStorage(store, home, id, {
    action: 'run', scope: 'all', runTrigger: 'schedule', scheduledFor: new Date(due).toISOString(),
  });
  assert.equal(caughtUp.schedule.lastResult.catchUp, true);
  assert.equal(caughtUp.schedule.lastResult.missedCount, 3);
  assert.equal(caughtUp.schedule.history.length, 1);
  assert.equal(caughtUp.schedule.history[0].scheduledFor, new Date(due).toISOString());
  assert.equal(caughtUp.schedule.history[0].trigger, 'schedule');
  assert.equal(caughtUp.schedule.history[0].catchUp, true);
  assert.equal(caughtUp.schedule.history[0].missedCount, 3);
  assert.equal(caughtUp.schedule.history[0].status, 'empty');
  assert.ok(Date.parse(caughtUp.schedule.nextRunAt) > Date.now());
  const manual = versionStorage(store, home, id, { action: 'run', scope: 'all', runTrigger: 'manual' });
  assert.equal(manual.schedule.lastResult.catchUp, false);
  assert.equal(manual.schedule.history.length, 2);
  assert.equal(manual.schedule.history[0].trigger, 'manual');
  assert.equal(manual.schedule.history[0].catchUp, false);
});

test('定时补跑按开始时刻判断，长扫描不会把准时任务误标成补跑', t => {
  const { home, store, id, write } = fixture(t);
  write('timer.bin', Buffer.from('content'));
  versionStorage(store, home, id, {
    action: 'schedule', scope: 'all',
    schedule: {
      enabled: true, mode: 'interval', intervalHours: 24, quotaOnly: true,
      notify: false,
    },
  });
  const originalNow = Date.now;
  let fakeNow = originalNow();
  Date.now = () => fakeNow;
  try {
    const scheduledFor = new Date(fakeNow - 59_000).toISOString();
    const result = versionStorage(store, home, id, {
      action: 'run', scope: 'all', runTrigger: 'schedule', scheduledFor,
    }, () => { fakeNow += 2_000; });
    assert.equal(result.schedule.lastResult.scheduledFor, scheduledFor);
    assert.equal(result.schedule.lastResult.catchUp, false);
    assert.equal(result.schedule.lastResult.missedCount, 1);
  } finally {
    Date.now = originalNow;
  }
});

test('定时失败按退避时间重试，成功后重置重试状态并保留通知设置', t => {
  if (process.platform === 'win32') return t.skip('Windows 无管理员权限时不能创建符号链接');
  const { home, store, id } = fixture(t);
  const link = join(home, 'version-content', id, 'broken-link.bin');
  mkdirSync(join(home, 'version-content', id), { recursive: true });
  symlinkSync(join(home, 'outside.bin'), link);
  const originalNow = Date.now;
  const base = Date.parse('2026-12-14T12:00:00.000Z');
  let fakeNow = base;
  Date.now = () => fakeNow;
  try {
    assert.equal(versionScheduleMaxRetries, 3);
    assert.deepEqual([1, 2, 3, 4].map(versionScheduleRetryDelay), [60_000, 300_000, 900_000, 900_000]);
    versionStorage(store, home, id, {
      action: 'schedule', scope: 'all',
      schedule: { enabled: true, intervalHours: 24, quotaOnly: false, notify: true },
    });
    const scheduledFor = new Date(base - 5_000).toISOString();
    assert.throws(() => versionStorage(store, home, id, {
      action: 'run', scope: 'all', runTrigger: 'schedule', scheduledFor,
    }), { code: 40901 });
    const failed = versionStorage(store, home, id, { action: 'preview', scope: 'all' }).schedule;
    assert.equal(failed.retryCount, 1);
    assert.equal(failed.retryScheduledFor, scheduledFor);
    assert.equal(failed.nextRunAt, new Date(base + 60_000).toISOString());
    assert.equal(failed.history[0].retryAttempt, 0);
    assert.equal(failed.history[0].nextRetryAt, failed.nextRunAt);
    const preserved = versionStorage(store, home, id, {
      action: 'schedule', scope: 'all',
      schedule: { enabled: true, intervalHours: 24, quotaOnly: false, notify: false },
    });
    assert.equal(preserved.schedule.retryCount, 1);
    assert.equal(preserved.schedule.nextRunAt, failed.nextRunAt);
    rmSync(link);
    fakeNow = base + 60_000;
    const recovered = versionStorage(store, home, id, {
      action: 'run', scope: 'all', runTrigger: 'schedule', scheduledFor,
    });
    assert.equal(recovered.schedule.retryCount, 0);
    assert.equal(recovered.schedule.retryScheduledFor, null);
    assert.equal(recovered.schedule.lastResult.retryAttempt, 1);
    assert.equal(recovered.schedule.lastResult.nextRetryAt, null);
    assert.equal(recovered.schedule.history[0].retryAttempt, 1);
    assert.equal(recovered.schedule.history[0].catchUp, false);
    assert.equal(recovered.schedule.history[0].status, 'empty');
    assert.equal(recovered.schedule.history[0].nextRetryAt, null);
    assert.ok(Date.parse(recovered.schedule.nextRunAt) > fakeNow);
  } finally {
    Date.now = originalNow;
  }
});

test('定时失败连续退避三次后停止重试并回到正常计划', t => {
  if (process.platform === 'win32') return t.skip('Windows 无管理员权限时不能创建符号链接');
  const { home, store, id } = fixture(t);
  const link = join(home, 'version-content', id, 'broken-link.bin');
  mkdirSync(join(home, 'version-content', id), { recursive: true });
  symlinkSync(join(home, 'outside.bin'), link);
  const originalNow = Date.now;
  const base = Date.parse('2026-12-14T12:00:00.000Z');
  let fakeNow = base;
  Date.now = () => fakeNow;
  try {
    versionStorage(store, home, id, {
      action: 'schedule', scope: 'all',
      schedule: { enabled: true, intervalHours: 24, quotaOnly: false, notify: false },
    });
    const scheduledFor = new Date(base - 5_000).toISOString();
    const run = () => assert.throws(() => versionStorage(store, home, id, {
      action: 'run', scope: 'all', runTrigger: 'schedule', scheduledFor,
    }), { code: 40901 });
    const preview = () => versionStorage(store, home, id, { action: 'preview', scope: 'all' }).schedule;
    run();
    assert.equal(preview().retryCount, 1);
    assert.equal(preview().nextRunAt, new Date(base + 60_000).toISOString());
    fakeNow = base + 60_000;
    run();
    assert.equal(preview().retryCount, 2);
    assert.equal(preview().nextRunAt, new Date(base + 6 * 60_000).toISOString());
    fakeNow = base + 6 * 60_000;
    run();
    assert.equal(preview().retryCount, 3);
    assert.equal(preview().nextRunAt, new Date(base + 21 * 60_000).toISOString());
    fakeNow = base + 21 * 60_000;
    run();
    const final = preview();
    assert.equal(final.retryCount, 0);
    assert.equal(final.retryScheduledFor, null);
    assert.equal(final.lastResult.retryAttempt, 3);
    assert.equal(final.lastResult.nextRetryAt, null);
    assert.equal(final.nextRunAt, new Date(fakeNow + 24 * 60 * 60 * 1000).toISOString());
    assert.deepEqual(final.history.slice(0, 4).map(item => item.retryAttempt), [3, 2, 1, 0]);
    assert.deepEqual(final.history.slice(0, 3).map(item => item.catchUp), [false, false, false]);
    assert.equal(final.history[3].catchUp, false);
    assert.equal(final.history[0].nextRetryAt, null);
  } finally {
    Date.now = originalNow;
  }
});

test('定时失败提醒带稳定签名，支持记录并可立即重试恢复', t => {
  if (process.platform === 'win32') return t.skip('Windows 无管理员权限时不能创建符号链接');
  const { home, store, id } = fixture(t);
  const link = join(home, 'version-content', id, 'broken-link.bin');
  mkdirSync(join(home, 'version-content', id), { recursive: true });
  symlinkSync(join(home, 'outside.bin'), link);
  const originalNow = Date.now;
  const base = Date.parse('2026-12-14T12:00:00.000Z');
  let fakeNow = base;
  Date.now = () => fakeNow;
  try {
    versionStorage(store, home, id, {
      action: 'schedule', scope: 'all',
      schedule: { enabled: true, intervalHours: 24, quotaOnly: false, notify: true },
    });
    const scheduledFor = new Date(base - 5_000).toISOString();
    assert.throws(() => versionStorage(store, home, id, {
      action: 'run', scope: 'all', runTrigger: 'schedule', scheduledFor,
    }), { code: 40901 });
    const reminder = versionStorageReminder(store, home);
    assert.equal(reminder.needed, true);
    assert.equal(reminder.kind, 'schedule-failed');
    assert.equal(reminder.notify, true);
    assert.match(reminder.signature, /^[a-f0-9]{64}$/u);
    assert.match(reminder.message, /定时清理失败/u);
    assert.match(reminder.message, /第 1\/3 次自动重试/u);
    assert.equal(versionStorageReminder(store, home).signature, reminder.signature);
    const recorded = recordVersionReminder(store, home, {
      signature: reminder.signature, channel: 'in-app',
    });
    assert.equal(recorded.kind, 'schedule-failed');
    rmSync(link);
    fakeNow = base + 5_000;
    const retried = versionStorage(store, home, id, {
      action: 'run', scope: 'all', runTrigger: 'retry',
    });
    assert.equal(retried.schedule.lastResult.trigger, 'retry');
    assert.equal(retried.schedule.lastResult.retryAttempt, 1);
    assert.equal(retried.schedule.lastResult.catchUp, false);
    assert.equal(retried.schedule.lastResult.status, 'empty');
    assert.equal(retried.schedule.retryCount, 0);
    assert.equal(retried.schedule.retryScheduledFor, null);
    assert.equal(retried.schedule.history[0].trigger, 'retry');
    assert.equal(versionStorageReminder(store, home).needed, false);
  } finally {
    Date.now = originalNow;
  }
});

test('提醒记录核对当前提醒签名并保存通知渠道历史', t => {
  const { root, home, store, id, write } = fixture(t);
  const first = write('提醒.bin', Buffer.from('old'));
  write('提醒.bin', Buffer.from('new'));
  store.run("UPDATE file_snapshots SET created_at='2020-01-01T00:00:00Z' WHERE id=?", first.id);
  store.run('INSERT OR REPLACE INTO version_retention VALUES(?,1,0)', id);
  const reminder = versionStorageReminder(store, home);
  assert.equal(reminder.needed, true);
  assert.equal(reminder.kind, 'eligible');
  assert.throws(() => recordVersionReminder(store, home, {
    signature: '0'.repeat(64), channel: 'in-app',
  }), { code: 40901 });
  const recorded = recordVersionReminder(store, home, {
    signature: reminder.signature, channel: 'system',
  });
  assert.equal(recorded.kind, 'eligible');
  assert.equal(recorded.channel, 'system');
  const preview = versionStorage(store, home, id, { action: 'preview', scope: 'all' });
  assert.equal(preview.reminderHistory.length, 1);
  assert.equal(preview.reminderHistory[0].signature, reminder.signature);
  assert.equal(existsSync(join(root, '提醒.bin')), true);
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

test('Excel 导出可按新增移除改值组合筛选并严格遵守复制字节上限', async t => {
  const { home, store, id, write, history } = fixture(t);
  const name = '组合筛选.xlsx';
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('明细');
  sheet.getCell('A1').value = '旧-' + '甲'.repeat(500);
  sheet.getCell('B1').value = '待移除';
  write(name, Buffer.from(await book.xlsx.writeBuffer()));
  const oldVersionId = history(name).items[0].version;
  sheet.getCell('A1').value = '新-' + '乙'.repeat(500);
  sheet.getCell('B1').value = null;
  sheet.getCell('C1').value = '唯一新增';
  write(name, Buffer.from(await book.xlsx.writeBuffer()));
  const [newVersion, oldVersion] = history(name).items;
  assert.equal(oldVersion.version, oldVersionId);
  const comparison = await compareVersion(store, home, id, name, newVersion.version, oldVersion.version);
  const expected = { currentHash: comparison.currentHash, versionHash: comparison.versionHash };
  const exported = options => exportVersionDiffCsv(store, home, id, name, newVersion.version, oldVersion.version,
    expected, undefined, { sheet: '明细', ...options });
  const changed = await exported({ kinds: ['changed'] });
  assert.equal(changed.rows, 1);
  assert.match(changed.csv, /"A1"/);
  assert.doesNotMatch(changed.csv, /"B1"|"C1"/);
  const removed = await exported({ kinds: ['removed'] });
  assert.equal(removed.rows, 1);
  assert.match(removed.csv, /"B1"/);
  const added = await exported({ kinds: ['added'] });
  assert.equal(added.rows, 1);
  assert.match(added.csv, /"C1"/);
  const addedOrRemoved = await exported({ kinds: ['added', 'removed'] });
  assert.equal(addedOrRemoved.rows, 2);
  assert.match(addedOrRemoved.csv, /"B1"/);
  assert.match(addedOrRemoved.csv, /"C1"/);
  const matchedField = await exported({ kinds: ['added'], query: '唯一新增', fields: ['after'] });
  assert.equal(matchedField.rows, 1);
  assert.match(matchedField.csv, /"C1"/);
  const excludedField = await exported({ kinds: ['added'], query: '唯一新增', fields: ['address'] });
  assert.equal(excludedField.rows, 0);
  const limited = await exported({ kinds: ['changed'], maxBytes: 1024 });
  assert.equal(limited.truncated, true);
  assert.equal(limited.rows, 0);
  assert.ok(Buffer.byteLength(limited.csv) <= 1024);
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

test('A-6：版本清理三阶段幂等（SQLITE_BUSY 续做、路径替换保护、无证据 ENOENT 不误计、取消整作业盲重放）', async t => {
  const { readFileSync: readText } = await import('node:fs');
  const { versionStorageAsync } = await import('../src/storage/version-storage.ts');
  const { root, home, store, id, write, stats } = fixture(t);

  // 1. 确认 database-jobs 权威标记 versionStorage 为不可整作业盲重放，且 database-worker.ts 遵循该集合
  const { WRITE_JOB_TYPES, NON_REPLAYABLE_WRITE_JOB_TYPES } = await import('../src/storage/database-jobs.ts');
  assert.equal(WRITE_JOB_TYPES.has('versionStorage'), true, '调度器仍必须将 versionStorage 视为写任务互斥');
  assert.equal(NON_REPLAYABLE_WRITE_JOB_TYPES.has('versionStorage'), true, 'versionStorage 不得做整作业忙重放');
  const workerSrc = readText(new URL('../src/storage/database-worker.ts', import.meta.url), 'utf8');
  assert.match(workerSrc, /!NON_REPLAYABLE_WRITE_JOB_TYPES\.has\(job\.type\)/u);

  // 2. 删完文件后汇总落账前遇 SQLITE_BUSY：重试续做不误报 40901、不重复记账
  const first = write('a6-busy.bin', Buffer.from('payload-1'));
  write('a6-busy.bin', Buffer.from('payload-2'));
  store.run("UPDATE file_snapshots SET created_at='2020-01-01T00:00:00Z' WHERE id=?", first.id);
  const preview = stats({ keep: 1, days: 7 });
  assert.equal(preview.eligible, 1);
  const origTransaction = store.transaction.bind(store);
  let busyInjected = false;
  store.transaction = fn => {
    const hasPendingPlan = store.get("SELECT count(*) AS n FROM version_cleanup_plans WHERE status='pending'")?.n > 0;
    const hasDeletedItem = store.get("SELECT count(*) AS n FROM version_cleanup_plan_items WHERE state='deleted'")?.n > 0;
    if (!busyInjected && hasPendingPlan && hasDeletedItem) {
      busyInjected = true;
      const err = new Error('database is locked');
      err.code = 'SQLITE_BUSY';
      throw err;
    }
    return origTransaction(fn);
  };
  const cleaned = await versionStorageAsync(store, home, id, { action: 'clean', keep: 1, days: 7, plan: preview.plan });
  store.transaction = origTransaction;
  assert.equal(busyInjected, true, '必须实际触发删后落账阶段 SQLITE_BUSY');
  assert.equal(cleaned.removed, 1);
  assert.equal(cleaned.released, Buffer.byteLength('payload-1'));
  assert.equal(store.get('SELECT count(*) AS n FROM version_cleanup').n, 1, '重试续做只得写 1 条清理账单');
  assert.equal(store.get("SELECT count(*) AS n FROM version_cleanup_plans WHERE status='pending'").n, 0);

  // 3. 路径被替换占用（identity 变化）：严禁删除新文件，标记 replaced，不计入 removed/released
  const victim = write('a6-replace.bin', Buffer.from('old-copy'));
  write('a6-replace.bin', Buffer.from('latest-copy'));
  store.run("UPDATE file_snapshots SET created_at='2020-01-01T00:00:00Z' WHERE id=?", victim.id);
  const victimPath = join(home, 'version-content', id, victim.afterHash + '.bin');
  const p2 = stats({ keep: 1, days: 7 });
  // 先手工写入 pending 计划，模拟计划创建后磁盘文件被外部替换
  const replacedPlanId = 'clean-test-replaced';
  const nowIso = new Date().toISOString();
  const statBefore = (await import('node:fs')).lstatSync(victimPath);
  const expectedIdentity = [statBefore.dev, statBefore.ino, statBefore.size, statBefore.ctimeMs].join(':');
  store.run(`INSERT INTO version_cleanup_plans(
    plan_id, action, scope, session_id, session_title, trigger, plan_hash,
    keep_count, days, quota_bytes, scheduled_for, timing_json, affected_labels_json,
    status, removed_count, released_bytes, started_at, completed_at, created_at, updated_at
  ) VALUES(?,'clean','session',?,'项目','manual',?,1,7,0,NULL,'{}','[]','pending',0,0,?,NULL,?,?)`,
  replacedPlanId, id, p2.plan, nowIso, nowIso, nowIso);
  store.run(`INSERT INTO version_cleanup_plan_items(
    plan_id, path, session_id, expected_identity, bytes, files_json, state, updated_at
  ) VALUES(?,?,?,?,?,?,'pending',?)`,
  replacedPlanId, victimPath, id, expectedIdentity, Buffer.byteLength('old-copy'), '["a6-replace.bin"]', nowIso);
  rmSync(victimPath);
  writeFileSync(victimPath, 'brand-new-replacement-file');
  const replacedRes = stats({ action: 'clean', keep: 1, days: 7, plan: p2.plan });
  assert.equal(replacedRes.removed, 0, '被替换的新文件不得计入 removed');
  assert.equal(readFileSync(victimPath, 'utf8'), 'brand-new-replacement-file', '严禁删除被替换的新文件');
  assert.equal(store.get('SELECT state FROM version_cleanup_plan_items WHERE plan_id=?', replacedPlanId).state, 'replaced');

  // 4. 无删除证据的 ENOENT：标记 missing_unverified，不计入 removed/released
  const missingPlanId = 'clean-test-missing';
  const missingPath = join(home, 'version-content', id, 'absent-copy.bin');
  store.run(`INSERT INTO version_cleanup_plans(
    plan_id, action, scope, session_id, session_title, trigger, plan_hash,
    keep_count, days, quota_bytes, scheduled_for, timing_json, affected_labels_json,
    status, removed_count, released_bytes, started_at, completed_at, created_at, updated_at
  ) VALUES(?,'clean','session',?,'项目','manual','missing-hash',1,7,0,NULL,'{}','[]','pending',0,0,?,NULL,?,?)`,
  missingPlanId, id, nowIso, nowIso, nowIso);
  store.run(`INSERT INTO version_cleanup_plan_items(
    plan_id, path, session_id, expected_identity, bytes, files_json, state, updated_at
  ) VALUES(?,?,?,?,?,?,'pending',?)`,
  missingPlanId, missingPath, id, '1:2:3:4', 123, '["absent.bin"]', nowIso);
  const missingRes = stats({ action: 'clean', keep: 1, days: 7, plan: 'missing-hash' });
  assert.equal(missingRes.removed, 0, '无删除证据的 ENOENT 不得计入 removed');
  assert.equal(missingRes.released, 0);
  assert.equal(store.get('SELECT state FROM version_cleanup_plan_items WHERE plan_id=?', missingPlanId).state, 'missing_unverified');
});
