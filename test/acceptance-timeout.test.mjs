import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CdpClient, waitFor,
} from '../scripts/acceptance-timeout.mjs';

class OpenSocket extends EventTarget {
  constructor() {
    super();
    this.readyState = 0;
    this.sent = [];
    queueMicrotask(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    });
  }

  send(value) {
    this.sent.push(value);
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
}

class HungHandshakeSocket extends EventTarget {
  readyState = 0;

  close() {
    this.readyState = 3;
  }
}

test('等待接口请求按总体期限取消且不会因探针忽略 signal 而永久挂起', async () => {
  const server = createServer((_request, response) => {
    response.once('close', () => { server.closedAt = Date.now(); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}/json/list`;
  const started = Date.now();
  await assert.rejects(waitFor('调试接口', ({ signal }) => fetch(url, { signal }), 80), /等待调试接口超时/u);
  assert.ok(Date.now() - started < 1_000);
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(server.closedAt, '取消后应关闭挂起的 HTTP 连接');
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));

  let release;
  const neverSettles = new Promise(resolve => { release = resolve; });
  const ignoredStart = Date.now();
  await assert.rejects(waitFor('忽略取消的探针', () => neverSettles, 50), /等待忽略取消的探针超时/u);
  assert.ok(Date.now() - ignoredStart < 1_000);
  release();
});

test('CDP WebSocket 握手和单次调用都有独立超时', async () => {
  const handshake = new CdpClient('ws://example.test/devtools', {
    handshakeTimeoutMs: 50,
    WebSocketImpl: HungHandshakeSocket,
  });
  await assert.rejects(handshake.ready, /握手超时/u);

  const client = new CdpClient('ws://example.test/devtools', {
    handshakeTimeoutMs: 500,
    callTimeoutMs: 50,
    WebSocketImpl: OpenSocket,
  });
  await client.ready;
  const started = Date.now();
  await assert.rejects(
    client.call('Runtime.evaluate', { expression: '1' }),
    /CDP Runtime\.evaluate超时/u,
  );
  assert.ok(Date.now() - started < 1_000);
  client.close();
});

test('调试端口只接受连接不返回数据时及时写失败报告并清理测试进程',
  { skip: process.platform !== 'darwin' }, t => {
    const directory = mkdtempSync(join(tmpdir(), 'creaone-acceptance-hang-'));
    let pid;
    t.after(() => {
      if (pid) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* 已被验收脚本清理。 */ }
      }
      rmSync(directory, { recursive: true, force: true });
    });
    const source = join(directory, 'hung-debug-server.c');
    const executable = join(directory, 'hung-debug-server');
    const pidFile = join(directory, 'pid');
    const report = join(directory, 'failed-report.json');
    writeFileSync(source, `
#include <arpa/inet.h>
#include <netinet/in.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

int main(int argc, char **argv) {
  int port = 0;
  for (int index = 1; index < argc; index++) {
    if (strncmp(argv[index], "--remote-debugging-port=", 24) == 0) {
      port = atoi(argv[index] + 24);
    }
  }
  const char *pidFile = getenv("FAKE_ACCEPTANCE_PID_FILE");
  if (pidFile) {
    FILE *file = fopen(pidFile, "w");
    if (file) {
      fprintf(file, "%d\\n", getpid());
      fclose(file);
    }
  }
  int server = socket(AF_INET, SOCK_STREAM, 0);
  int reuse = 1;
  setsockopt(server, SOL_SOCKET, SO_REUSEADDR, &reuse, sizeof(reuse));
  struct sockaddr_in address = {0};
  address.sin_family = AF_INET;
  address.sin_port = htons((unsigned short)port);
  inet_pton(AF_INET, "127.0.0.1", &address.sin_addr);
  if (server < 0 || port <= 0 || bind(server, (struct sockaddr *)&address, sizeof(address)) != 0 ||
      listen(server, 1) != 0) return 2;
  int client = accept(server, NULL, NULL);
  if (client < 0) return 3;
  for (;;) pause();
}
`);
    execFileSync('xcrun', ['clang', '-O0', '-o', executable, source], { stdio: 'pipe' });
    const result = spawnSync(process.execPath, [
      fileURLToPath(new URL('../scripts/verify-packaged-app.mjs', import.meta.url)),
      '--executable', executable,
      '--version', '1.3.6',
      '--data-dir', join(directory, 'data'),
      '--report', report,
      '--debug-timeout-ms', '3000',
    ], {
      encoding: 'utf8',
      timeout: 10_000,
      env: { ...process.env, FAKE_ACCEPTANCE_PID_FILE: pidFile },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /等待Electron 调试页面超时/u);
    assert.equal(existsSync(report), true);
    const failed = JSON.parse(readFileSync(report, 'utf8'));
    assert.equal(failed.status, 'failed');
    assert.equal(failed.failedCheck, 'packaged-startup');
    assert.match(failed.firstError, /Electron 调试页面超时/u);
    assert.ok(existsSync(pidFile), `假应用未启动：${result.stdout}\n${result.stderr}`);
    pid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.ok(pid > 0);
    assert.throws(() => process.kill(pid, 0), error => error.code === 'ESRCH');
  });
