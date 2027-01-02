import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deliverableFileRevision } from '../common/deliverable.ts';
import { createKeychain } from '../electron/keychain.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { Store } from '../src/storage/db.ts';

test('视频产物经会话授权流式读取，支持 Range 拖动并隔离其他会话', { timeout: 20_000 }, async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-video-')));
  const home = join(root, 'data');
  const project = join(root, 'project');
  mkdirSync(project);
  const video = join(project, '演示 1.mp4');
  const note = join(project, '说明.txt');
  const bytes = Buffer.from('0123456789abcdef');
  writeFileSync(video, bytes);
  writeFileSync(note, '不是视频');
  const runtime = await startRuntime({ host: createKeychain(), home });
  t.after(async () => {
    await runtime.close();
    rmSync(root, { recursive: true, force: true });
  });

  const request = (path, method = 'GET', body) => fetch(runtime.config.baseUrl + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + runtime.config.token,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const api = async (...args) => {
    const response = await request(...args);
    const payload = await response.json();
    assert.equal(payload.code, 0, payload.message);
    return payload.data;
  };
  const { id: workspaceId } = await api('/workspaces', 'POST', {
    name: '视频项目', kind: 'coding', rootPath: project,
  });
  const { id: sessionId } = await api('/sessions', 'POST', { workspaceId });
  const issue = (path, revision = deliverableFileRevision(statSync(path)), owner = sessionId) =>
    request('/sessions/' + owner + '/previews', 'POST', {
      resources: [{ kind: 'deliverable', path, revision }]
    });
  const media = async (...args) => {
    const response = await issue(...args);
    const payload = await response.json();
    assert.equal(payload.code, 0, payload.message);
    return new URL(payload.data.tickets[0].url, runtime.config.baseUrl).toString();
  };
  const url = await media(video);

  const full = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('Content-Type'), 'video/mp4');
  assert.equal(full.headers.get('Accept-Ranges'), 'bytes');
  assert.equal(full.headers.get('Content-Length'), String(bytes.length));
  assert.equal(full.headers.get('Cache-Control'), 'private, no-cache');
  assert.equal(full.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), bytes);

  const range = await fetch(url, {
    headers: { Range: 'bytes=2-5' },
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('Content-Range'), 'bytes 2-5/16');
  assert.equal(range.headers.get('Content-Length'), '4');
  assert.equal(Buffer.from(await range.arrayBuffer()).toString(), '2345');

  const suffix = await fetch(url, {
    headers: { Range: 'bytes=-3' },
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(suffix.status, 206);
  assert.equal(suffix.headers.get('Content-Range'), 'bytes 13-15/16');
  assert.equal(Buffer.from(await suffix.arrayBuffer()).toString(), 'def');

  const openEnded = await fetch(url, {
    headers: { Range: 'bytes=12-' },
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(openEnded.status, 206);
  assert.equal(openEnded.headers.get('Content-Range'), 'bytes 12-15/16');
  assert.equal(Buffer.from(await openEnded.arrayBuffer()).toString(), 'cdef');

  const clamped = await fetch(url, {
    headers: { Range: 'bytes=14-99' },
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(clamped.status, 206);
  assert.equal(clamped.headers.get('Content-Range'), 'bytes 14-15/16');
  assert.equal(Buffer.from(await clamped.arrayBuffer()).toString(), 'ef');

  for (const invalid of ['bytes=16-', 'bytes=5-2', 'bytes=0-1,4-5', 'items=0-1']) {
    const rejected = await fetch(url, {
      headers: { Range: invalid },
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(rejected.status, 416, invalid);
    assert.equal(rejected.headers.get('Content-Range'), 'bytes */16');
    assert.equal((await rejected.arrayBuffer()).byteLength, 0);
  }

  const head = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(10_000) });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('Content-Length'), String(bytes.length));
  assert.equal((await head.arrayBuffer()).byteLength, 0);

  const legacy = new URL(runtime.config.baseUrl + '/sessions/' + sessionId + '/deliverable');
  legacy.searchParams.set('path', video);
  legacy.searchParams.set('v', deliverableFileRevision(statSync(video)));
  legacy.searchParams.set('token', runtime.config.token);
  const legacyQueryToken = await fetch(legacy, { signal: AbortSignal.timeout(10_000) });
  assert.equal(legacyQueryToken.status, 401);
  const noToken = await fetch(legacy.origin + legacy.pathname + '?path=' + encodeURIComponent(video), {
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(noToken.status, 401);

  const nonVideo = await issue(note);
  assert.equal(nonVideo.status, 400);
  assert.equal((await nonVideo.json()).code, 40001);

  const oldRevision = deliverableFileRevision(statSync(video));
  const replacement = Buffer.from('ABCDEFGHIJKLMNOP');
  writeFileSync(video, replacement);
  const staleRange = await fetch(url, {
    headers: { Range: 'bytes=2-5' },
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(staleRange.status, 409);
  assert.equal((await staleRange.json()).code, 40901);
  const staleRevision = await issue(video, oldRevision);
  assert.equal(staleRevision.status, 409);
  assert.equal((await staleRevision.json()).code, 40901);
  const freshUrl = await media(video);
  assert.notEqual(freshUrl, url);
  const freshRange = await fetch(freshUrl, {
    headers: { Range: 'bytes=2-5' },
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(freshRange.status, 206);
  assert.equal(Buffer.from(await freshRange.arrayBuffer()).toString(), 'CDEF');
  const missingVersion = await request('/sessions/' + sessionId + '/deliverable?path=' + encodeURIComponent(video));
  assert.equal(missingVersion.status, 400);
  assert.equal((await missingVersion.json()).code, 40001);

  const firstPersonal = await api('/sessions', 'POST', { workspaceId: 'personal' });
  const secondPersonal = await api('/sessions', 'POST', { workspaceId: 'personal' });
  const firstExport = join(home, 'exports', firstPersonal.id);
  mkdirSync(firstExport, { recursive: true });
  const privateVideo = join(firstExport, 'private.mp4');
  writeFileSync(privateVideo, bytes);
  const denied = await issue(privateVideo, deliverableFileRevision(statSync(privateVideo)), secondPersonal.id);
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).code, 40301);
});

test('工作区外单文件只读授权支持视频 Range 播放，撤销/替换/跨会话/删会话立即失效', { timeout: 20_000 }, async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-ext-video-')));
  const home = join(root, 'data');
  const project = join(root, 'project');
  const outside = join(root, 'outside');
  mkdirSync(project);
  mkdirSync(outside);
  const original = join(outside, 'CreaOne-Team.mp4');
  const output = join(outside, 'CreaOne-Team_18mb.mp4');
  writeFileSync(original, Buffer.from('ORIGINAL01234567'));
  writeFileSync(output, Buffer.from('OUTPUT0123456789'));

  const runtime = await startRuntime({ host: createKeychain(), home });
  t.after(async () => {
    await runtime.close();
    rmSync(root, { recursive: true, force: true });
  });

  const request = (path, method = 'GET', body) => fetch(runtime.config.baseUrl + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + runtime.config.token,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const api = async (...args) => {
    const response = await request(...args);
    const payload = await response.json();
    assert.equal(payload.code, 0, payload.message);
    return payload.data;
  };
  const { id: workspaceId } = await api('/workspaces', 'POST', { name: '项目', kind: 'coding', rootPath: project });
  const { id: sessionA } = await api('/sessions', 'POST', { workspaceId });
  const { id: sessionB } = await api('/sessions', 'POST', { workspaceId });

  // 旧的 deliverable 路径接口仍然拒绝工作区外文件。
  const legacyExternal = await request('/sessions/' + sessionA + '/previews', 'POST', {
    resources: [{ kind: 'deliverable', path: output, revision: deliverableFileRevision(statSync(output)) }],
  });
  assert.equal(legacyExternal.status, 403);

  // 选错文件时拒绝授权，不串到原文件。
  await assert.rejects(
    runtime.authorizeExternalDeliverable(sessionA, workspaceId, original, output),
    error => error?.deliverableReason === 'needs_selection',
  );

  // 授权输出文件后，完整路径与同回复短名命中同一授权，原文件仍独立未授权。
  const authorized = await runtime.authorizeExternalDeliverable(sessionA, workspaceId, output, output);
  assert.equal(authorized.externalReadOnly, true);
  assert.ok(authorized.externalGrantId);
  const byPath = await runtime.deliverable(sessionA, output);
  assert.equal(byPath.externalGrantId, authorized.externalGrantId);
  await assert.rejects(
    runtime.deliverable(sessionA, original),
    error => error?.deliverableReason === 'needs_selection',
  );

  // 跨会话无法复用授权或签发外部视频票据。
  const crossSession = await request('/sessions/' + sessionB + '/previews', 'POST', {
    resources: [{ kind: 'external_deliverable', grantId: authorized.externalGrantId, revision: deliverableFileRevision(authorized.stat) }],
  });
  assert.equal(crossSession.status, 403);

  // 合法会话签发外部视频票据并支持 Range 拖动。
  const issued = await api('/sessions/' + sessionA + '/previews', 'POST', {
    resources: [{ kind: 'external_deliverable', grantId: authorized.externalGrantId, revision: deliverableFileRevision(authorized.stat) }],
  });
  const mediaUrl = new URL(issued.tickets[0].url, runtime.config.baseUrl).toString();
  const range = await fetch(mediaUrl, { headers: { Range: 'bytes=0-5' }, signal: AbortSignal.timeout(10_000) });
  assert.equal(range.status, 206);
  assert.equal(Buffer.from(await range.arrayBuffer()).toString(), 'OUTPUT');

  // 撤销授权后旧票据立即失效。
  assert.equal(runtime.revokeExternalDeliverable(sessionA, authorized.externalGrantId), true);
  const revokedRes = await fetch(mediaUrl, { signal: AbortSignal.timeout(10_000) });
  assert.equal(revokedRes.status, 401);

  // 文件内容替换后旧授权自动失效并返回 changed。
  const reauthorized = await runtime.authorizeExternalDeliverable(sessionA, workspaceId, output, output);
  writeFileSync(output, Buffer.from('REPLACED01234567'));
  await assert.rejects(
    runtime.deliverable(sessionA, output, { grantId: reauthorized.externalGrantId }),
    error => error?.deliverableReason === 'changed',
  );
});

test('会话助手回复引用的工作区外文件点击后自动只读授权，未引用或受保护路径仍拦截', { timeout: 20_000 }, async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-ext-auto-')));
  const home = join(root, 'data');
  const project = join(root, 'project');
  const outside = join(root, 'outside');
  mkdirSync(project);
  mkdirSync(outside);
  const output = join(outside, 'CreaOne-Team_18mb.mp4');
  const unreferenced = join(outside, 'unreferenced.mp4');
  writeFileSync(output, Buffer.from('OUTPUT0123456789'));
  writeFileSync(unreferenced, Buffer.from('SECRET0123456789'));

  const db = new Store(home);
  const { id: workspaceId } = db.createWorkspace({ name: '项目', kind: 'coding', rootPath: project });
  const session = db.createSession({ workspaceId });
  const other = db.createSession({ workspaceId });
  const protectedPath = join(home, 'private.mp4');
  writeFileSync(protectedPath, Buffer.from('PRIVATE0123456789'));
  const message = db.append(session.id, 'assistant', 'assistant_message', {
    turnId: 'turn-video',
    content: [
      `输出文件：\`${output}\``,
      '简称 `CreaOne-Team_18mb.mp4` 可直接查看。',
      `受保护路径：\`${protectedPath}\``,
    ].join('\n'),
  });
  db.close();

  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [] });
  t.after(async () => {
    await runtime.close();
    rmSync(root, { recursive: true, force: true });
  });

  const context = { messageId: message.id, turnId: 'turn-video' };
  const opened = await runtime.deliverable(session.id, output, context);
  assert.equal(opened.target, output);
  assert.equal(opened.externalReadOnly, true);
  assert.ok(opened.externalGrantId);

  const byShortName = await runtime.deliverable(session.id, 'CreaOne-Team_18mb.mp4', context);
  assert.equal(byShortName.target, output);
  assert.equal(byShortName.externalGrantId, opened.externalGrantId);

  await assert.rejects(
    runtime.deliverable(session.id, unreferenced, context),
    error => error?.deliverableReason === 'needs_selection' && error?.canSelectFile === true,
  );
  await assert.rejects(
    runtime.deliverable(other.id, output, context),
    error => error?.deliverableReason === 'needs_selection' && error?.canSelectFile === true,
  );
  await assert.rejects(
    runtime.deliverable(session.id, protectedPath, context),
    error => error?.deliverableReason === 'denied' && error?.canSelectFile === false,
  );
});
