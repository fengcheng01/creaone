import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { startRuntime } from './runtime-test-support.mjs';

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

test('附件预检复用最终执行引擎规则：覆盖 CSV、过大文件、非 UTF-8、NUL、硬链接与 ~ 路径差异', async t => {
  const { linkSync } = await import('node:fs');
  const { homedir } = await import('node:os');
  const { isPathAttachmentAvailableForHarness } = await import('../src/runtime/attachment-prompt.ts');
  const { maxFileBytes } = await import('../src/storage/file-state.ts');

  const home = realpathSync(mkdtempSync(join(tmpdir(), 'creaone-attach-rules-home-')));
  const workspaceDir = realpathSync(mkdtempSync(join(tmpdir(), 'creaone-attach-rules-ws-')));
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

  const wsRes = await post(runtime, '/workspaces', { name: '引擎规则空间', kind: 'coding', rootPath: workspaceDir });
  const workspaceId = wsRes.json.data.id;
  const sessionRes = await post(runtime, '/sessions', { workspaceId, title: '规则测试' });
  const sessionId = sessionRes.json.data.id;

  // 正常 CSV、超 2 MiB CSV、含 NUL 二进制、非法 UTF-8
  writeFileSync(join(workspaceDir, 'ok.csv'), 'a,b\n1,2\n');
  writeFileSync(join(workspaceDir, 'big.csv'), Buffer.alloc(maxFileBytes + 1, 0x61));
  writeFileSync(join(workspaceDir, 'bin.dat'), Buffer.from([0x61, 0x00, 0x62]));
  writeFileSync(join(workspaceDir, 'gbk.txt'), Buffer.from([0xc4, 0xe3, 0xba, 0xc3]));

  const refs = [
    { kind: 'file', path: 'ok.csv' },
    { kind: 'file', path: 'big.csv' },
    { kind: 'file', path: 'bin.dat' },
    { kind: 'file', path: 'gbk.txt' },
  ];

  // 内置引擎严格校验 UTF-8 / NUL / 2 MiB 容量（含 .csv）
  const nativeCheck = await post(runtime, `/sessions/${sessionId}/attachments/check`, {
    harnessId: 'creaone-native',
    attachments: refs,
  });
  assert.equal(nativeCheck.status, 200);
  assert.deepEqual(nativeCheck.json.data.available, [{ kind: 'file', path: 'ok.csv' }]);
  assert.deepEqual(nativeCheck.json.data.unavailable, [
    { kind: 'file', path: 'big.csv' },
    { kind: 'file', path: 'bin.dat' },
    { kind: 'file', path: 'gbk.txt' },
  ]);

  // 切换为外部引擎：只校验路径合法与常规可读文件
  const extCheck = await post(runtime, `/sessions/${sessionId}/attachments/check`, {
    harnessId: 'claude-code',
    attachments: refs,
  });
  assert.equal(extCheck.status, 200);
  assert.deepEqual(extCheck.json.data.available, refs);
  assert.deepEqual(extCheck.json.data.unavailable, []);

  // 非 Windows：硬链接的已上传附件会被 readRegularFile 拒绝，预检必须同样返回 unavailable
  if (process.platform !== 'win32') {
    const content = 'hardlink-check';
    const upRes = await post(runtime, `/sessions/${sessionId}/attachments`, {
      fileName: 'hl.txt',
      mime: 'text/plain',
      size: Buffer.byteLength(content),
      base64Data: Buffer.from(content).toString('base64'),
    });
    const hlId = upRes.json.data.id;
    linkSync(join(home, 'attachments', sessionId, hlId), join(home, 'hl-copy.txt'));
    const hlCheck = await post(runtime, `/sessions/${sessionId}/attachments/check`, {
      attachments: [{ kind: 'file', id: hlId }],
    });
    assert.deepEqual(hlCheck.json.data.available, []);
    assert.deepEqual(hlCheck.json.data.unavailable, [{ kind: 'file', id: hlId }]);
  }

  // ~/... 路径口径差异：内置引擎展开 ~，外部引擎 workspacePath 不展开 ~
  const homeRoot = realpathSync(homedir());
  const homeWs = realpathSync(mkdtempSync(join(homeRoot, '.creaone-tilde-test-')));
  t.after(() => rmSync(homeWs, { recursive: true, force: true }));
  const sampleFile = join(homeWs, 'note.txt');
  writeFileSync(sampleFile, 'hello');
  const relFromHome = sampleFile.slice(homeRoot.length + 1);
  const tildePath = '~/' + relFromHome;
  assert.equal(
    isPathAttachmentAvailableForHarness({ root: homeWs, path: tildePath, harnessId: 'creaone-native', protectedHome: home }),
    true
  );
  assert.equal(
    isPathAttachmentAvailableForHarness({ root: homeWs, path: tildePath, harnessId: 'claude-code', protectedHome: home }),
    false
  );

  // 正式发送仍会强制重验（直接发越界路径给会话应被拒绝）
  const sendRes = await post(runtime, `/sessions/${sessionId}/messages`, {
    content: '检查越界',
    attachments: [{ kind: 'file', path: '../escape.txt' }],
  });
  assert.notEqual(sendRes.json.code, 0);
});
