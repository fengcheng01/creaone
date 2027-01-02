import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { startRuntime } from './runtime-test-support.mjs';

const sheet = { title: 'Report', columns: ['Amount'], rows: [{ Amount: 3 }] };

async function sandbox(t) {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-delete-')));
  const home = join(temp, 'runtime');
  let runtime;
  t.after(async () => {
    await runtime?.close();
    rmSync(temp, { recursive: true, force: true });
  });
  runtime = await startRuntime({
    home, appPath: temp, externalHarnesses: [], host: { encrypt: value => value, decrypt: value => value },
  });
  const { baseUrl, token } = runtime.config;
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const request = async (route, method, body) => (await fetch(baseUrl + route, {
    method, headers, body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  })).json();
  const api = async (route, method, body) => {
    const result = await request(route, method, body);
    assert.equal(result.code, 0, JSON.stringify(result));
    return result.data;
  };
  const session = workspaceId => api('/sessions', 'POST', { workspaceId });
  const exportExcel = (id, payload = sheet) => api(`/sessions/${id}/export/excel`, 'POST', payload);
  return { api, request, baseUrl, headers, home, temp, session, exportExcel };
}

test('session and workspace deletion remove snapshot backups and preserve workspace exports', async t => {
  const { api, request, home, temp, session, exportExcel } = await sandbox(t);
  const project = join(temp, 'project');
  mkdirSync(project);
  const workspace = await api('/workspaces', 'POST', { name: 'Project', kind: 'coding', rootPath: project });
  const records = [];
  for (const fileName of ['session.xlsx', 'workspace-a.xlsx', 'workspace-b.xlsx']) {
    const { id } = await session(workspace.id);
    writeFileSync(join(project, fileName), 'previous export');
    const { filePath } = await exportExcel(id, { ...sheet, fileName });
    const backups = join(home, 'snapshots', id);
    const files = readdirSync(backups, { recursive: true }).filter(file => file.endsWith('.bak'));
    assert.equal(files.length, 1);
    assert.equal(readFileSync(join(backups, files[0]), 'utf8'), 'previous export');
    records.push({ id, backups, filePath, bytes: readFileSync(filePath) });
  }

  await api(`/sessions/${records[0].id}`, 'DELETE');
  assert.equal(existsSync(records[0].backups), false);
  assert.equal(existsSync(records[1].backups), true);
  assert.equal(existsSync(records[2].backups), true);
  await api(`/workspaces/${workspace.id}`, 'DELETE');
  for (const { id, backups, filePath, bytes } of records) {
    assert.equal(existsSync(backups), false);
    assert.deepEqual(readFileSync(filePath), bytes);
    assert.equal((await request(`/sessions/${id}/snapshots`)).code, 40401);
  }
});

test('successful deletes remove Runtime exports only for the deleted sessions', async t => {
  const { api, request, home, session, exportExcel } = await sandbox(t);
  const otherWorkspace = await api('/workspaces', 'POST', { name: 'Other', kind: 'personal' });
  const retained = await session('personal');
  const deletedSession = await session('personal');
  const deletedWithWorkspace = await session(otherWorkspace.id);
  for (const { id } of [retained, deletedSession, deletedWithWorkspace]) await exportExcel(id);

  assert.equal((await request('/workspaces/personal', 'DELETE')).code, 40301);
  assert.equal(existsSync(join(home, 'exports', deletedSession.id, 'Report.xlsx')), true);
  await api(`/sessions/${deletedSession.id}`, 'DELETE');
  await api(`/workspaces/${otherWorkspace.id}`, 'DELETE');
  assert.equal(existsSync(join(home, 'exports', deletedSession.id)), false);
  assert.equal(existsSync(join(home, 'exports', deletedWithWorkspace.id)), false);
  assert.equal(existsSync(join(home, 'exports', retained.id, 'Report.xlsx')), true);
});

test('cleanup leaves linked artifact targets intact and still removes independent directories', async t => {
  const { api, home, temp, session, exportExcel } = await sandbox(t);
  const { id } = await session('personal');
  const outside = join(temp, 'workspace');
  const sentinel = join(outside, id, 'keep.bak');
  mkdirSync(join(outside, id), { recursive: true });
  writeFileSync(sentinel, 'workspace file');
  symlinkSync(outside, join(home, 'snapshots'), 'junction');

  await exportExcel(id);
  const exportDir = join(home, 'exports', id);
  symlinkSync(join(outside, id), join(exportDir, 'linked-folder'), 'junction');
  await api(`/sessions/${id}`, 'DELETE');
  assert.equal(existsSync(exportDir), false);
  assert.equal(readFileSync(sentinel, 'utf8'), 'workspace file');

  const linked = await session('personal');
  const linkedDir = join(home, 'exports', linked.id);
  symlinkSync(join(outside, id), linkedDir, 'junction');
  await api(`/sessions/${linked.id}`, 'DELETE');
  assert.equal(realpathSync.native(linkedDir), join(outside, id));
  assert.equal(readFileSync(sentinel, 'utf8'), 'workspace file');
});

test('an in-flight export cannot recreate Runtime files after workspace deletion', async t => {
  const { api, baseUrl, headers, home, session } = await sandbox(t);
  const workspace = await api('/workspaces', 'POST', { name: 'Exports', kind: 'personal' });
  const { id } = await session(workspace.id);
  const body = JSON.stringify(sheet);
  const pending = httpRequest(baseUrl + `/sessions/${id}/export/excel`, {
    method: 'POST',
    headers: { ...headers, Expect: '100-continue', 'Content-Length': Buffer.byteLength(body) },
    signal: AbortSignal.timeout(5000),
  });

  try {
    const response = once(pending, 'response');
    const deleted = once(pending, 'continue').then(async () => {
      await api(`/workspaces/${workspace.id}`, 'DELETE');
      pending.end(body);
    });
    pending.flushHeaders();
    const [[res]] = await Promise.all([response, deleted]);
    const chunks = [];
    for await (const chunk of res) chunks.push(chunk);
    assert.equal(JSON.parse(Buffer.concat(chunks).toString()).code, 40401);
    assert.equal(existsSync(join(home, 'exports', id)), false);
    assert.equal(existsSync(join(home, 'snapshots', id)), false);
  } finally {
    pending.destroy();
  }
});

const missingSession = '00000000-0000-4000-8000-000000000000';

test('startup removes snapshot and export directories whose session no longer exists', async t => {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-sweep-')));
  const home = join(temp, 'runtime');
  const options = { home, appPath: temp, externalHarnesses: [], host: { encrypt: value => value, decrypt: value => value } };
  let runtime = await startRuntime(options);
  t.after(async () => {
    await runtime?.close();
    rmSync(temp, { recursive: true, force: true });
  });
  const { baseUrl, token } = runtime.config;
  const { data } = await (await fetch(baseUrl + '/sessions', { method: 'POST', body: JSON.stringify({ workspaceId: 'personal' }),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(5000) })).json();
  await runtime.close();
  const stale = [join(home, 'snapshots', missingSession, 'turn', 'note.bak'), join(home, 'exports', missingSession, 'Report.xlsx')];
  const retained = [join(home, 'snapshots', data.id, 'turn', 'note.bak'), join(home, 'exports', data.id, 'Report.xlsx'),
    join(home, 'snapshots', 'loose.bak')];
  for (const file of [...stale, ...retained]) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'content');
  }

  runtime = await startRuntime(options);
  for (const file of stale) assert.equal(existsSync(file), false, file);
  for (const file of retained) assert.equal(existsSync(file), true, file);
});

test('startup sweep leaves entries behind linked snapshot and export folders intact', async t => {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-sweep-links-')));
  const home = join(temp, 'runtime');
  const outside = join(temp, 'outside');
  mkdirSync(home, { recursive: true });
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const sentinel = join(outside, missingSession, 'keep.bak');
  mkdirSync(dirname(sentinel), { recursive: true });
  writeFileSync(sentinel, 'external file');
  // 根目录是指向外部的联接：其下内容不属于运行时，名字像已删除的会话也不得清扫。
  symlinkSync(outside, join(home, 'snapshots'), 'junction');
  // 会话目录本身是联接时只认真实目录：链接与其目标都保留。
  const linked = join(home, 'exports', missingSession);
  mkdirSync(join(home, 'exports'), { recursive: true });
  symlinkSync(dirname(sentinel), linked, 'junction');

  const runtime = await startRuntime({ home, appPath: temp, externalHarnesses: [], host: { encrypt: value => value, decrypt: value => value } });
  await runtime.close();
  assert.equal(existsSync(linked), true);
  assert.equal(readFileSync(sentinel, 'utf8'), 'external file');
});
