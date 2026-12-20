import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { startRuntime } from '../src/runtime/server.ts';

const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS1EAAAAASUVORK5CYII=';

async function post(runtime, path, body) {
  const res = await fetch(runtime.config.baseUrl + path, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + runtime.config.token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

test('附件可用性校验接口区分可用、类型不匹配、已删除及越界附件，并拒绝非法参数', async t => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'creaone-attach-check-home-')));
  const workspaceDir = realpathSync(mkdtempSync(join(tmpdir(), 'creaone-attach-check-ws-')));
  const runtime = await startRuntime({
    host: createKeychain(),
    home,
    externalHarnesses: [],
    islandBridgePath: null,
  });
  t.after(async () => {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  const wsRes = await post(runtime, '/workspaces', { name: '附件校验空间', kind: 'coding', rootPath: workspaceDir });
  assert.equal(wsRes.status, 200);
  const workspaceId = wsRes.json.data.id;

  const sessionRes = await post(runtime, '/sessions', { workspaceId, title: '校验测试' });
  assert.equal(sessionRes.status, 200);
  const sessionId = sessionRes.json.data.id;

  // 上传图片与文本附件
  const pngBytes = Buffer.from(pngBase64, 'base64');
  const imgRes = await post(runtime, `/sessions/${sessionId}/attachments`, {
    fileName: 'shot.png',
    mime: 'image/png',
    size: pngBytes.length,
    base64Data: pngBase64,
  });
  assert.equal(imgRes.status, 200);
  const imgId = imgRes.json.data.id;

  const txtContent = '需要核对的内容';
  const txtRes = await post(runtime, `/sessions/${sessionId}/attachments`, {
    fileName: 'note.txt',
    mime: 'text/plain',
    size: Buffer.byteLength(txtContent),
    base64Data: Buffer.from(txtContent).toString('base64'),
  });
  assert.equal(txtRes.status, 200);
  const txtId = txtRes.json.data.id;

  // 上传一个随后会被物理删除的附件
  const deletedRes = await post(runtime, `/sessions/${sessionId}/attachments`, {
    fileName: 'gone.txt',
    mime: 'text/plain',
    size: Buffer.byteLength('gone'),
    base64Data: Buffer.from('gone').toString('base64'),
  });
  assert.equal(deletedRes.status, 200);
  const deletedId = deletedRes.json.data.id;
  unlinkSync(join(home, 'attachments', sessionId, deletedId));

  // 工作区文件
  writeFileSync(join(workspaceDir, 'exists.md'), 'hello');

  const checkRes = await post(runtime, `/sessions/${sessionId}/attachments/check`, {
    attachments: [
      { kind: 'image', id: imgId },
      { kind: 'file', id: txtId },
      { kind: 'file', path: 'exists.md' },
      // 类型不匹配（图片当作 file 查询）
      { kind: 'file', id: imgId },
      // 内容已被删除的上传附件
      { kind: 'file', id: deletedId },
      // 不存在的工作区文件
      { kind: 'file', path: 'missing.md' },
      // 越界路径
      { kind: 'file', path: '../escape.txt' },
    ],
  });
  assert.equal(checkRes.status, 200);
  assert.deepEqual(checkRes.json.data.available, [
    { kind: 'image', id: imgId },
    { kind: 'file', id: txtId },
    { kind: 'file', path: 'exists.md' },
  ]);
  assert.deepEqual(checkRes.json.data.unavailable, [
    { kind: 'file', id: imgId },
    { kind: 'file', id: deletedId },
    { kind: 'file', path: 'missing.md' },
    { kind: 'file', path: '../escape.txt' },
  ]);

  // 超过 12 个附件返回 40001
  const tooMany = Array.from({ length: 13 }, (_, idx) => ({
    kind: 'file',
    path: `f-${idx}.txt`,
  }));
  const tooManyRes = await post(runtime, `/sessions/${sessionId}/attachments/check`, {
    attachments: tooMany,
  });
  assert.equal(tooManyRes.json.code, 40001);

  // 非法 ID 返回 40001
  const badIdRes = await post(runtime, `/sessions/${sessionId}/attachments/check`, {
    attachments: [{ kind: 'image', id: '../bad' }],
  });
  assert.equal(badIdRes.json.code, 40001);
});
