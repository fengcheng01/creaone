/**
 * 真实 Electron 网络栈的分片下载取消回归：本地 HTTPS 服务先发送部分字节并保持连接，
 * 取消后下载 Promise 必须立即结算、释放占用并清理临时文件，且能立刻用同名文件重试。
 * Electron 主进程必须等首个模块加载完成才触发 ready，这里用 then 而不是顶层 await。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { app, net, session } from 'electron';
import { createUpdateInstaller } from '../electron/update-installer.ts';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function main() {
  const workspace = mkdtempSync(join(tmpdir(), 'creaone-update-cancel-electron-'));
  try {
    const keyPath = join(workspace, 'key.pem');
    const certPath = join(workspace, 'cert.pem');
    execFileSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-keyout', keyPath, '-out', certPath, '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
    const payload = Buffer.from('real electron update payload');
    const server = createServer({ key: readFileSync(keyPath), cert: readFileSync(certPath) }, (request, response) => {
      if (request.url === '/slow') {
        response.writeHead(200, { 'content-length': '100000' });
        response.write(payload.subarray(0, 5));
        return;
      }
      response.writeHead(200, { 'content-length': String(payload.length) });
      response.end(payload);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    session.defaultSession.setCertificateVerifyProc((_request, callback) => callback(0));
    const directory = join(workspace, 'updates');
    const installer = createUpdateInstaller({
      request: url => net.request({ url, method: 'GET', redirect: 'manual' }),
      directory,
      quit: () => {},
      downloadIdleTimeoutMs: 0,
    });
    const stalled = installer.download({
      fileName: 'CreaOne-cancel.exe', url: `https://127.0.0.1:${port}/slow`, sha256: 'a'.repeat(64),
    }, () => {});
    await delay(500);
    const cancelStarted = Date.now();
    await installer.cancel();
    const cancelled = await Promise.race([
      stalled,
      delay(4000).then(() => ({ ok: true, error: '取消后仍未结算（超时）' })),
    ]);
    assert.equal(cancelled.ok, false, '取消后必须结算为失败');
    assert.match(cancelled.error, /已取消下载/u);
    assert.ok(Date.now() - cancelStarted < 4000, '取消应立即结算');
    assert.deepEqual(readdirSync(directory).filter(name => name.includes('.part')), [], '取消后不应残留临时文件');

    const digest = createHash('sha256').update(payload).digest('hex');
    const retried = await installer.download({
      fileName: 'CreaOne-cancel.exe', url: `https://127.0.0.1:${port}/full`, sha256: digest,
    }, () => {});
    assert.equal(retried.ok, true, retried.error);
    assert.equal(readFileSync(retried.filePath, 'utf8'), payload.toString());
    console.log('PASS 真实 Electron 分片下载取消回归通过：取消立即结算、无残留、可同名重试');
    server.close();
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

app.whenReady()
  .then(() => main())
  .then(() => app.quit())
  .catch(error => {
    console.error('FAIL', error?.stack || error);
    process.exitCode = 1;
    app.quit();
  });
setTimeout(() => {
  console.error('FAIL 超时未完成');
  process.exitCode = 1;
  app.quit();
}, 60000).unref();
