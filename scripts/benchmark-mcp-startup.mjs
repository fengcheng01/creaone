// 比较两个工作树在相同 stdio 负载下的运行时启动与工具就绪时间。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createKeychain } from '../electron/keychain.ts';
import { Store } from '../src/storage/db.ts';

const fixture = fileURLToPath(new URL('../test/fixtures/fake-mcp.mjs', import.meta.url));
const roots = process.argv.slice(2);
if (!roots.length) roots.push('.');
const median = rows => rows.sort((a,b) => a - b)[Math.floor(rows.length / 2)];
for (const root of roots) {
  const { startRuntime } = await import(pathToFileURL(resolve(root, 'src/runtime/server.ts')));
  for (const count of [0, 8]) {
    const samples = [];
    for (let i = 0; i < 6; i++) {
      const home = mkdtempSync(join(tmpdir(), 'mcp-start-'));
      const host = createKeychain();
      const store = new Store(home);
      for (let j = 0; j < count; j++) store.saveMcpServer({
        name: 'local-' + j, transport: 'stdio', command: process.execPath, args: [fixture],
      }, host);
      store.close();
      const start = performance.now();
      const runtime = await startRuntime({ host, home, externalHarnesses: [] });
      try {
        const listen = performance.now() - start;
        const { baseUrl, token } = runtime.config;
        const headers = { Authorization: 'Bearer ' + token };
        await (await fetch(baseUrl + '/health', { headers })).json();
        const health = performance.now() - start;
        // 直接读取隔离测试库，不通过设置页触发刷新。
        const reader = new Store(home, true);
        try {
          let connected = 0;
          while (connected < count && performance.now() - start < 1200) {
            await delay(10);
            connected = reader.mcpServers().filter(s => s.status === 'connected').length;
          }
          if (i) samples.push({ listen, health, ready: connected === count && count ? performance.now() - start : 0, connected });
        } finally { reader.close(); }
      } finally {
        await runtime.close();
        rmSync(home, { force: true, recursive: true });
      }
    }
    console.log(root, count, Object.fromEntries(Object.keys(samples[0]).map(key => [key, +median(samples.map(r => r[key])).toFixed(1)])));
  }
}
