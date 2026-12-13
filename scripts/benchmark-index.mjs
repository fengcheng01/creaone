import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { app } from 'electron';
import { createKeychain } from '../electron/dist/electron/keychain.js';
import { Store } from '../electron/dist/src/storage/db.js';
import { startRuntime } from '../electron/dist/src/runtime/server.js';

const home = mkdtempSync(join(tmpdir(), 'creaone-index-'));
app.setPath('userData', home);
app.setPath('sessionData', home);
const active = process.argv.includes('--active');
const distinct = process.argv.includes('--distinct');

void app.whenReady().then(async () => {
  const db = new Store(home);
  let runtime;
  try {
    db.patchUpdateConfig({ autoCheckOnStartup: false });
    const workspace = db.createWorkspace({ name: '当前项目', rootPath: home, kind: 'coding' });
    const foreground = db.createSession({ workspaceId: workspace.id, title: '交互检索' });
    const content = Array.from({ length: 3200 }, (_, i) =>
      'src/view/component-' + i + '.ts checked ' + (i * 72347).toString(16) + ' in 24ms, 0 warnings, 0 errors\n').join('');
    db.transaction(() => {
      for (let i = 0; i < 100; i++) {
        const { id } = db.createSession({ workspaceId: 'personal' });
        const body = distinct ? content.replaceAll('src/view/', 'src/view-' + String(i).padStart(2, '0') + '/') : content;
        for (let j = 0; j < 6; j++) db.append(id, 'tool', 'tool_result', { output: body + i + '-' + j });
      }
    });
    const pending = () => db.get('SELECT count(*) n FROM log_search WHERE signature IS NULL').n;
    assert.equal(pending(), 600);
    runtime = await startRuntime({ home, host: createKeychain(), islandBridgePath: null, externalHarnesses: [] });
    const query = async () => {
      const res = await fetch(runtime.config.baseUrl + '/sessions?workspaceId=' + workspace.id + '&q=交互', {
        headers: { Authorization: 'Bearer ' + runtime.config.token },
      });
      const result = await res.json();
      assert.deepEqual(result.data.map(item => item.id), [foreground.id]);
    };
    const start = performance.now();
    if (active) await query();
    while (pending() === 600 && performance.now() - start < 15000) await sleep(5);
    const first = performance.now();
    const times = [];
    // 从首批落盘后开始请求，固定 16 次，排除工作线程首次启动时间。
    if (active) for (let i = 0; i < 16; i++) {
      const t = performance.now();
      await query();
      times.push(performance.now() - t);
      await sleep(15);
    }
    while (pending() && performance.now() - start < 30000) await sleep(5);
    assert.equal(pending(), 0);
    console.log(process.platform, process.arch, process.versions.electron, JSON.stringify({
      active, distinct, firstBatchMs: Math.round(first - start), completeMs: Math.round(performance.now() - start),
      maxQueryMs: times.length ? +Math.max(...times).toFixed(2) : null,
    }));
  } finally {
    await runtime?.close();
    db.close();
  }
}).then(() => 0, error => {
  console.error(error);
  return 1;
}).then(code => {
  rmSync(home, { recursive: true, force: true });
  app.exit(code);
});
