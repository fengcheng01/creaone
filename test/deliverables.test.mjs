import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { inspectDeliverable, resolveDeliverable } from '../src/runtime/deliverables.ts';
import { Store } from '../src/storage/db.ts';

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-files-')));
  const home = join(root, '.runtime');
  const store = new Store(home);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const { id } = store.createWorkspace({ name: '产物', kind: 'coding', rootPath: root });
  const session = store.createSession({ workspaceId: id });
  const file = (path, sid = session.id) => resolveDeliverable(store, home, sid, path);
  return { root, home, store, file };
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
