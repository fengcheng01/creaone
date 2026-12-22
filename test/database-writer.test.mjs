import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { DatabaseWriter } from '../src/storage/database-writer.ts';
import { Store } from '../src/storage/db.ts';
import { persistentPermissionGate } from '../src/runtime/permission-gate.ts';
import { SessionRouter } from '../src/runtime/harnesses/session-router.ts';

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

test('1.5 秒外部写锁期间真实 SessionRouter 轮次不阻塞主进程、eventId 一致且终态落盘后送达', { timeout: 25_000 }, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'creaone-router-lock-')));
  const wsDir = realpathSync(mkdtempSync(join(tmpdir(), 'creaone-router-ws-')));
  const store = new Store(home);
  const locker = new DatabaseSync(join(home, 'creaone.sqlite'));
  const writer = new DatabaseWriter(home, { busyTimeoutMs: 50, maxWaitMs: 10_000 });
  try {
    const ws = store.createWorkspace({ name: 'lock-router-ws', kind: 'coding', rootPath: wsDir });
    const session = store.createSession({ workspaceId: ws.id, scene: 'coding', title: 'router-lock' });

    const sseEvents = [];
    let turnCompletedDbReady = false;
    const gate = persistentPermissionGate(
      store,
      (type, data, _replayTurnId, eventId) => {
        sseEvents.push({ type, data, eventId });
        if (type === 'approval_required' && 'approvalId' in data) {
          queueMicrotask(() => {
            try { gate.resolve(data.approvalId, 'allow_once'); } catch { /* 已处理 */ }
          });
        }
      },
      undefined,
      writer,
    );

    const publishTurn = (type, data, _replayTurnId, eventId) => {
      sseEvents.push({ type, data, eventId });
      if (type === 'turn_completed') {
        const persisted = store.events(session.id);
        turnCompletedDbReady = persisted.some(ev => ev.type === 'turn_completed' && ev.id === eventId)
          && persisted.some(ev => ev.type === 'assistant_message');
      }
    };

    let maxLagMs = 0;
    let lastTick = performance.now();
    const monitor = setInterval(() => {
      const now = performance.now();
      const lag = now - lastTick - 20;
      if (lag > maxLagMs) maxLagMs = lag;
      lastTick = now;
    }, 20);

    const adapter = {
      id: 'pi',
      name: 'Pi Test',
      kind: 'builtin',
      capabilities: {
        supportsResume: true, supportsStreaming: true, supportsTools: true,
        supportsImages: false, supportsWriteWorker: false,
      },
      probe: async () => { throw new Error('unused'); },
      run: async (_req, callbacks) => {
        callbacks.bind('ext-lock-1');
        callbacks.delivered();
        // 在轮次进行中持有 1.5s 排他写锁，复现实时事件并发落库时的锁竞争压测。
        locker.exec('BEGIN EXCLUSIVE');
        locker.prepare("INSERT INTO app_settings(key, value_json) VALUES('router_lock', '1')").run();
        const releaseLock = delay(1500).then(() => {
          locker.exec('COMMIT');
        });
        callbacks.emit('tool_call', { callId: 'c1', toolName: 'read_file', args: { path: 'a.txt' }, riskLevel: 'L1' });
        callbacks.emit('tool_result', { callId: 'c1', toolName: 'read_file', ok: true, summary: 'ok', output: 'hello', durationMs: 5 });
        const approved = await callbacks.approve({
          callId: 'c2', toolName: 'run_shell', riskLevel: 'L3', commandOrPath: 'python3 -c "print(1)"',
          guardrail: 'force_confirm', allowSession: false,
        });
        assert.equal(approved, true);
        callbacks.emit('tool_call', { callId: 'c2', toolName: 'run_shell', args: { command: 'python3 -c "print(1)"' }, riskLevel: 'L3' });
        callbacks.emit('tool_result', { callId: 'c2', toolName: 'run_shell', ok: true, summary: 'ok', output: '1', durationMs: 8 });
        callbacks.emit('text_delta', { delta: '写锁测试完成' });
        await releaseLock;
      },
    };

    const router = new SessionRouter({
      store,
      writer,
      native: {
        id: 'creaone-native',
        loop: {
          isActive: () => false,
          close: async () => {},
          forget: () => {},
          recordSnapshot: () => {},
        },
        select: () => { throw new Error('unused'); },
      },
      registry: {
        get: id => { assert.equal(id, 'pi'); return adapter; },
        retain: () => () => {},
        resolveExecutable: () => process.execPath,
        resolveExecutableAsync: async () => process.execPath,
        cachedInfo: () => undefined,
        modelContextWindow: () => undefined,
        rememberContextWindow: () => {},
      },
      checkpoints: {
        captureBefore: async () => null,
        captureAfter: async () => null,
        coversPath: () => false,
      },
      snapshots: {
        home,
        watchExternal: () => () => null,
        settleCheckpoint: () => {},
      },
      gate,
      publish: publishTurn,
      titles: { schedule() {} },
    });

    const started = router.start(session.id, { content: '测试写锁', harnessId: 'pi' });
    await started.ready;
    // 等待轮次完成 SSE 送达
    for (let i = 0; i < 400 && !sseEvents.some(e => e.type === 'turn_completed'); i++) {
      await delay(20);
    }
    clearInterval(monitor);

    assert.equal(
      sseEvents.some(e => e.type === 'turn_completed'),
      true,
      `应收到 turn_completed SSE 事件，实际收到: ${JSON.stringify(sseEvents.map(e => ({ type: e.type, code: e.data?.code, message: e.data?.message })))}`,
    );
    assert.equal(turnCompletedDbReady, true, 'turn_completed 推送时整轮终态与正文应已落盘');
    assert.ok(maxLagMs < 80, `主进程事件循环最大停顿应 < 80ms，实测 ${maxLagMs.toFixed(1)}ms`);

    const dbEvents = store.events(session.id);
    const dbIds = new Set(dbEvents.map(ev => ev.id));
    for (let i = 1; i < dbEvents.length; i++) {
      assert.ok(dbEvents[i].seq > dbEvents[i - 1].seq, '数据库 seq 必须严格单调递增');
    }

    const persistedTypes = [
      'turn_started', 'tool_call', 'tool_result', 'approval_required',
      'approval_resolved', 'assistant_message', 'turn_completed',
    ];
    for (const expectedType of persistedTypes) {
      assert.ok(dbEvents.some(ev => ev.type === expectedType), `数据库缺少事件 ${expectedType}`);
    }

    // 校验所有带 eventId 的持久化事件与数据库 events.id 100% 一致
    const checkedTypes = new Set(['turn_started', 'tool_call', 'tool_result', 'approval_required', 'approval_resolved', 'turn_completed']);
    const trackedSse = sseEvents.filter(ev => checkedTypes.has(ev.type));
    assert.ok(trackedSse.length >= 6);
    for (const ev of trackedSse) {
      assert.ok(ev.eventId && dbIds.has(ev.eventId), `SSE 事件 ${ev.type} 的 eventId (${ev.eventId}) 未与落库 events.id 一致`);
    }
    console.log(`ROUTER_LOCK_BENCH: maxLagMs=${maxLagMs.toFixed(1)}, dbEvents=${dbEvents.length}`);
  } finally {
    await writer.close().catch(() => {});
    try { locker.close(); } catch { /* 已关闭 */ }
    store.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
  }
});
