import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Store } from '../src/storage/db.ts';
import { Snapshots } from '../src/storage/snapshots.ts';
import { fileConflictConfirmation, fileConflictConfirmationCovers } from '../src/storage/file-conflict-preview.ts';

function fixture(t) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-snapshot-mode-')));
  const root = join(base, 'workspace');
  const storage = join(base, 'data');
  mkdirSync(root);
  const store = new Store(storage);
  t.after(() => {
    store.close();
    rmSync(base, { recursive: true, force: true });
  });
  const workspace = store.createWorkspace({ name: '权限', kind: 'coding', rootPath: root });
  const session = store.createSession({ workspaceId: workspace.id });
  return { root, storage, store, session, snapshots: new Snapshots(store, storage) };
}

const mode = path => statSync(path).mode & 0o777;

test('普通快照记录写后权限，用户收紧权限后普通和强制撤销都保留文件', {
  skip: process.platform === 'win32',
}, t => {
  const { root, store, session, snapshots } = fixture(t);
  const path = join(root, 'note.txt');
  writeFileSync(path, '原始\n');
  chmodSync(path, 0o640);

  const snapshot = snapshots.write(session.id, 'mode-turn', root, path, 'Agent 修改\n');
  if (snapshot.id === null) assert.fail('应生成普通快照');
  assert.equal(store.get('SELECT after_mode AS afterMode FROM file_snapshots WHERE id=?', snapshot.id).afterMode, 0o640);
  chmodSync(path, 0o600);

  const ordinary = snapshots.revert(snapshot.id, false);
  assert.equal(ordinary.reverted, false);
  assert.deepEqual(ordinary.skippedFiles, [
    { filePath: 'note.txt', reason: 'changed', detail: 'permission_changed' },
  ]);
  assert.equal(ordinary.partial, true);
  assert.equal(readFileSync(path, 'utf8'), 'Agent 修改\n');
  assert.equal(mode(path), 0o600);

  const forced = snapshots.revert(snapshot.id, true);
  assert.equal(forced.reverted, false);
  assert.deepEqual(forced.skippedFiles, [
    { filePath: 'note.txt', reason: 'changed', detail: 'permission_changed' },
  ]);
  assert.equal(readFileSync(path, 'utf8'), 'Agent 修改\n');
  assert.equal(mode(path), 0o600);
});

test('整轮强制撤销只跳过权限已变化的文件，其余文件照常恢复', {
  skip: process.platform === 'win32',
}, t => {
  const { root, session, snapshots } = fixture(t);
  const changed = join(root, 'changed.txt');
  const unchanged = join(root, 'unchanged.txt');
  for (const path of [changed, unchanged]) {
    writeFileSync(path, '原始\n');
    chmodSync(path, 0o640);
  }
  snapshots.write(session.id, 'turn', root, changed, '修改一\n');
  snapshots.write(session.id, 'turn', root, unchanged, '修改二\n');
  chmodSync(changed, 0o600);

  const result = snapshots.revertTurn(session.id, 'turn', true);
  assert.equal(result.reverted, true);
  assert.equal(result.partial, true);
  assert.deepEqual(result.revertedFiles, ['unchanged.txt']);
  assert.deepEqual(result.skippedFiles, [
    { filePath: 'changed.txt', reason: 'changed', detail: 'permission_changed' },
  ]);
  assert.equal(readFileSync(changed, 'utf8'), '修改一\n');
  assert.equal(mode(changed), 0o600);
  assert.equal(readFileSync(unchanged, 'utf8'), '原始\n');
  assert.equal(mode(unchanged), 0o640);
});

test('旧快照缺少写后权限时恢复内容但保留当前权限', {
  skip: process.platform === 'win32',
}, t => {
  const { root, store, session, snapshots } = fixture(t);
  const path = join(root, 'legacy.txt');
  writeFileSync(path, '原始\n');
  chmodSync(path, 0o640);
  const snapshot = snapshots.write(session.id, 'legacy-turn', root, path, '修改\n');
  if (snapshot.id === null) assert.fail('应生成普通快照');
  store.run('UPDATE file_snapshots SET after_mode=NULL WHERE id=?', snapshot.id);
  chmodSync(path, 0o600);

  const result = snapshots.revert(snapshot.id, false);
  assert.equal(result.reverted, true);
  assert.equal(result.skippedFiles, undefined);
  assert.equal(readFileSync(path, 'utf8'), '原始\n');
  assert.equal(mode(path), 0o600);
});

test('旧数据库升级后普通快照表获得写后权限字段，既有记录保持未核验', t => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-snapshot-migrate-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const database = join(base, 'creaone.sqlite');
  const old = new DatabaseSync(database);
  old.exec(`
    CREATE TABLE file_snapshots (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn_id TEXT NOT NULL, file_path TEXT NOT NULL,
      is_new INTEGER NOT NULL, before_hash TEXT NOT NULL, after_hash TEXT NOT NULL, snapshot_path TEXT,
      mode INTEGER, additions INTEGER NOT NULL, deletions INTEGER NOT NULL, diff_text TEXT NOT NULL,
      reverted INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
    );
    INSERT INTO file_snapshots VALUES
      ('legacy','session','turn','note.txt',0,'before','after',NULL,420,0,0,'',0,'2026-01-01T00:00:00Z');
  `);
  old.close();

  const store = new Store(base);
  try {
    assert.ok(store.db.prepare('PRAGMA table_info(file_snapshots)').all().some(column => column.name === 'after_mode'));
    assert.equal(store.get('SELECT after_mode AS afterMode FROM file_snapshots WHERE id=?', 'legacy').afterMode, null);
  } finally {
    store.close();
  }
});

test('进程掩码不会改变已有文件权限，新建文件仍遵守掩码', {
  skip: process.platform === 'win32',
}, t => {
  const previousUmask = process.umask(0o022);
  try {
    const { root, store, session, snapshots } = fixture(t);
    const existing = join(root, 'existing.txt');
    writeFileSync(existing, '原始\n');
    chmodSync(existing, 0o664);
    const snapshot = snapshots.write(session.id, 'umask-existing', root, existing, 'Agent 修改\n');
    if (snapshot.id === null) assert.fail('应生成普通快照');
    assert.equal(mode(existing), 0o664);
    assert.equal(store.get('SELECT after_mode AS afterMode FROM file_snapshots WHERE id=?', snapshot.id).afterMode, 0o664);
    assert.equal(store.get("SELECT after_mode AS afterMode FROM file_writes WHERE session_id=? AND file_path='existing.txt' ORDER BY rowid DESC LIMIT 1",
      session.id).afterMode, 0o664);
    assert.equal(snapshots.revert(snapshot.id, false).reverted, true);
    assert.equal(mode(existing), 0o664);

    process.umask(0o077);
    const created = join(root, 'created.txt');
    snapshots.write(session.id, 'umask-created', root, created, '新建内容\n');
    assert.equal(mode(created), 0o600);
  } finally {
    process.umask(previousUmask);
  }
});

test('普通快照撤销已删除文件时按原权限恢复', {
  skip: process.platform === 'win32',
}, t => {
  const previousUmask = process.umask(0o022);
  try {
    const { root, session, snapshots } = fixture(t);
    const path = join(root, 'deleted.txt');
    writeFileSync(path, '原始\n');
    chmodSync(path, 0o664);
    const capture = snapshots.watchExternal(session.id, 'delete-turn', root, path);
    rmSync(path);
    const snapshot = capture();
    assert.ok(snapshot?.id);

    const result = snapshots.revert(snapshot.id, false);
    assert.equal(result.reverted, true);
    assert.equal(readFileSync(path, 'utf8'), '原始\n');
    assert.equal(mode(path), 0o664);
  } finally {
    process.umask(previousUmask);
  }
});

test('外部修改后的回滚先返回当前内容与待恢复内容的比较预览', t => {
  const { root, session, snapshots } = fixture(t);
  const path = join(root, 'conflict.txt');
  writeFileSync(path, '交付基线\n');
  const snapshot = snapshots.write(session.id, 'conflict-turn', root, path, 'Agent 修改\n');
  if (snapshot.id === null) assert.fail('应生成普通快照');
  writeFileSync(path, '用户后来补充的新内容\n');

  assert.throws(() => snapshots.revert(snapshot.id, false), error => {
    assert.equal(error.code, 40901);
    assert.equal(error.data.kind, 'rollback');
    assert.equal(error.data.currentLabel, '当前磁盘内容');
    assert.equal(error.data.incomingLabel, '确认回滚后将写入');
    assert.equal(error.data.files.length, 1);
    const [file] = error.data.files;
    assert.equal(file.filePath, 'conflict.txt');
    assert.equal(file.current.textPreview, '用户后来补充的新内容\n');
    assert.equal(file.incoming.textPreview, '交付基线\n');
    assert.match(file.diffText, /-用户后来补充的新内容/u);
    assert.match(file.diffText, /\+交付基线/u);
    return true;
  });
  assert.equal(readFileSync(path, 'utf8'), '用户后来补充的新内容\n');
});

test('普通快照整轮回滚展示全部冲突，旧确认在再次修改后失效', t => {
  const { root, session, snapshots } = fixture(t);
  const first = join(root, 'first.txt');
  const second = join(root, 'second.txt');
  writeFileSync(first, 'A 原始\n');
  writeFileSync(second, 'B 原始\n');
  snapshots.write(session.id, 'multi-conflict', root, first, 'A Agent\n');
  snapshots.write(session.id, 'multi-conflict', root, second, 'B Agent\n');
  writeFileSync(first, 'A 用户\n');
  writeFileSync(second, 'B 用户\n');

  let stale;
  assert.throws(() => snapshots.revertTurn(session.id, 'multi-conflict', false), error => {
    assert.equal(error.code, 40901);
    assert.deepEqual(error.data.files.map(file => file.filePath).sort(), ['first.txt', 'second.txt']);
    stale = fileConflictConfirmation(error.data.files);
    assert.equal(fileConflictConfirmationCovers(stale, error.data.files.slice(0, 1)), true);
    return true;
  });
  writeFileSync(first, 'A 再次修改\n');
  assert.throws(
    () => snapshots.revertTurn(session.id, 'multi-conflict', true, stale),
    error => {
      assert.equal(error.code, 40901);
      assert.deepEqual(error.data.files.map(file => file.filePath).sort(), ['first.txt', 'second.txt']);
      assert.equal(error.data.files.find(file => file.filePath === 'first.txt').current.textPreview, 'A 再次修改\n');
      return true;
    },
  );
  assert.equal(readFileSync(first, 'utf8'), 'A 再次修改\n');
  assert.equal(readFileSync(second, 'utf8'), 'B 用户\n');

  let fresh;
  assert.throws(() => snapshots.revertTurn(session.id, 'multi-conflict', false), error => {
    fresh = fileConflictConfirmation(error.data.files);
    return true;
  });
  const result = snapshots.revertTurn(session.id, 'multi-conflict', true, fresh);
  assert.equal(result.reverted, true);
  assert.deepEqual(result.revertedFiles.sort(), ['first.txt', 'second.txt']);
  assert.equal(readFileSync(first, 'utf8'), 'A 原始\n');
  assert.equal(readFileSync(second, 'utf8'), 'B 原始\n');
});
