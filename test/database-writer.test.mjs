import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { DatabaseWriter } from '../src/storage/database-writer.ts';
import { Store } from '../src/storage/db.ts';

test('DatabaseWriter 在 1.5 秒外部写锁竞争期间不阻塞主进程事件循环且零丢写', { timeout: 20_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-db-writer-'));
  const store = new Store(home);
  const locker = new DatabaseSync(join(home, 'creaone.sqlite'));
  const writer = new DatabaseWriter(home, { busyTimeoutMs: 50, maxWaitMs: 10_000 });
  try {
    const ws = store.createWorkspace({ name: 'lock-test', kind: 'personal' });
    // 独立连接持有 1.5 秒排他写锁
    locker.exec('BEGIN EXCLUSIVE');
    locker.prepare("INSERT INTO app_settings(key, value_json) VALUES('lock_marker', '1')").run();

    let maxLagMs = 0;
    let lastTick = performance.now();
    const monitor = setInterval(() => {
      const now = performance.now();
      const lag = now - lastTick - 20;
      if (lag > maxLagMs) maxLagMs = lag;
      lastTick = now;
    }, 20);

    const pendingWrites = [
      writer.run({ type: 'createSession', input: { workspaceId: ws.id, title: 's1' } }),
      writer.run({ type: 'createSession', input: { workspaceId: ws.id, title: 's2' } }),
      writer.run({
        type: 'execTransaction',
        statements: [
          { sql: "INSERT INTO app_settings(key, value_json) VALUES('w1', '10')" },
          { sql: "INSERT INTO app_settings(key, value_json) VALUES('w2', '20')" },
        ],
      }),
      writer.run({
        type: 'execTransaction',
        statements: [
          { sql: "INSERT INTO app_settings(key, value_json) VALUES('w3', '30')" },
        ],
      }),
      writer.run({ type: 'createSession', input: { workspaceId: ws.id, title: 's3' } }),
    ];

    await delay(1500);
    locker.exec('COMMIT');

    const results = await Promise.all(pendingWrites);
    clearInterval(monitor);

    assert.equal(results.length, 5);
    assert.ok(maxLagMs < 80, `主进程事件循环最大停顿应 < 80ms，实测 ${maxLagMs.toFixed(1)}ms`);

    // 核对全部写入 100% 落盘且无丢失
    const titles = store.sessions(ws.id).map(s => s.title).sort();
    assert.deepEqual(titles, ['s1', 's2', 's3']);
    for (const [key, expected] of [['w1', '10'], ['w2', '20'], ['w3', '30']]) {
      const row = store.get('SELECT value_json AS v FROM app_settings WHERE key=?', key);
      assert.equal(row?.v, expected);
    }
    console.log(`DB_WRITER_LOCK_BENCH: maxLagMs=${maxLagMs.toFixed(1)}`);

    // 验证 close() 会等待排队写入完成后才退出
    const tailWrite = writer.run({
      type: 'execTransaction',
      statements: [{ sql: "INSERT INTO app_settings(key, value_json) VALUES('tail', '99')" }],
    });
    await writer.close();
    await tailWrite;
    assert.equal(store.get("SELECT value_json AS v FROM app_settings WHERE key='tail'")?.v, '99');
  } finally {
    await writer.close().catch(() => {});
    try { locker.close(); } catch { /* 已关闭 */ }
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});
