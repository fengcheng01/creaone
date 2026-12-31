import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { DatabaseWriter } from '../src/storage/database-writer.ts';
import { Store } from '../src/storage/db.ts';
import { isSqliteBusyError } from '../src/storage/database-connection.ts';
import { persistentPermissionGate } from '../src/runtime/permission-gate.ts';
import { SessionRouter } from '../src/runtime/harnesses/session-router.ts';

test('DatabaseWriter 只在真实 busy 通知后释放锁，并返回持久化回执后完成关闭', { timeout: 10_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-writer-receipt-'));
  const store = new Store(home);
  const locker = new DatabaseSync(join(home, 'creaone.sqlite'));
  const busy = Promise.withResolvers();
  const writer = new DatabaseWriter(home, {
    busyTimeoutMs: 1,
    maxWaitMs: 5_000,
    onBusy: event => {
      if (event.op === 'execTransaction' && event.attempt === 1) busy.resolve(event);
    },
  });
  t.after(async () => {
    await writer.close().catch(() => {});
    try { locker.close(); } catch { /* 已关闭。 */ }
    store.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const workspace = store.createWorkspace({ name: 'receipt', kind: 'personal' });
  locker.exec('BEGIN EXCLUSIVE');
  locker.prepare("INSERT INTO app_settings(key, value_json) VALUES('held', '1')").run();
  const receipt = writer.run({
    type: 'execTransaction',
    statements: [{ sql: "INSERT INTO app_settings(key, value_json) VALUES('receipt', 'committed')" }],
  });
  const observed = await busy.promise;
  assert.equal(observed.delayMs > 0, true);
  assert.equal(store.get("SELECT value_json AS value FROM app_settings WHERE key='receipt'"), undefined,
    '拿到写锁前不得把写入当成完成');
  locker.exec('COMMIT');
  await receipt;
  assert.equal(store.get("SELECT value_json AS value FROM app_settings WHERE key='receipt'")?.value, 'committed');
  await writer.close();
  assert.equal(workspace.id.length > 0, true);
});

test('DatabaseWriter 临时标题保持自动命名，最终标题或手动改名后不可再覆盖', { timeout: 10_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-writer-title-'));
  const store = new Store(home);
  const writer = new DatabaseWriter(home);
  t.after(async () => {
    await writer.close().catch(() => {});
    store.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const session = store.createSession({ workspaceId: 'personal', harnessId: 'native' });
  const eventId = 'title-provisional-event';
  const saved = await writer.run({
    type: 'assignProvisionalSessionTitle',
    sessionId: session.id,
    title: 'OMP 原生适配器开发',
    eventId,
    createdAt: '2026-12-31T00:00:00.000Z',
  });
  assert.equal(saved, true);
  assert.equal(store.session(session.id).title, 'OMP 原生适配器开发');
  assert.equal(store.isSessionTitleAuto(session.id), true);
  assert.equal(await writer.run({
    type: 'assignProvisionalSessionTitle',
    sessionId: session.id,
    title: '第二次临时标题应被拒绝',
  }), false);
  const events = store.events(session.id);
  assert.equal(events.filter(event => event.type === 'session_title_updated').length, 1);
  assert.equal(events.find(event => event.id === eventId)?.payload.title, 'OMP 原生适配器开发');

  assert.equal(await writer.run({ type: 'finalizeSessionTitle', sessionId: session.id }), true);
  assert.equal(store.isSessionTitleAuto(session.id), false);
  assert.equal(await writer.run({
    type: 'assignSessionTitle', sessionId: session.id, title: '不应覆盖的模型标题',
  }), false);
  assert.equal(store.session(session.id).title, 'OMP 原生适配器开发');

  const manual = store.createSession({ workspaceId: 'personal', harnessId: 'native' });
  store.updateSession(manual.id, { title: '用户手动标题' });
  assert.equal(await writer.run({
    type: 'assignProvisionalSessionTitle', sessionId: manual.id, title: '不应覆盖的临时标题',
  }), false);
  assert.equal(store.session(manual.id).title, '用户手动标题');
});

test('DatabaseWriter 在关闭等待中遇到 Worker 退出会拒绝在途与排队写入并释放等待者', { timeout: 10_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-writer-close-failure-'));
  const store = new Store(home);
  const locker = new DatabaseSync(join(home, 'creaone.sqlite'));
  const busy = Promise.withResolvers();
  const writer = new DatabaseWriter(home, {
    busyTimeoutMs: 1,
    maxWaitMs: 5_000,
    onBusy: event => {
      if (event.attempt === 1) busy.resolve();
    },
  });
  t.after(async () => {
    await writer.close().catch(() => {});
    try { locker.close(); } catch { /* 已关闭。 */ }
    store.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  locker.exec('BEGIN EXCLUSIVE');
  locker.prepare("INSERT INTO app_settings(key, value_json) VALUES('close-held', '1')").run();
  const operation = {
    type: 'execTransaction',
    statements: [{ sql: "INSERT INTO app_settings(key, value_json) VALUES('close-test', '1')" }],
  };
  const inFlight = writer.run(operation).catch(error => error);
  const queued = writer.run(operation).catch(error => error);
  await busy.promise;
  const closing = writer.close();
  await writer.worker.terminate();
  await Promise.race([
    closing,
    delay(5_000).then(() => assert.fail('关闭等待在 Worker 退出后未释放')),
  ]);
  assert.ok((await inFlight) instanceof Error);
  assert.ok((await queued) instanceof Error);
  locker.exec('ROLLBACK');
});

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
    let lockHeld = true;
    let ticksWhileLocked = 0;
    let lastTick = performance.now();
    const monitor = setInterval(() => {
      const now = performance.now();
      const lag = now - lastTick - 20;
      if (lag > maxLagMs) maxLagMs = lag;
      if (lockHeld) ticksWhileLocked++;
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
    lockHeld = false;

    const results = await Promise.all(pendingWrites);
    clearInterval(monitor);

    assert.equal(results.length, 5);
    assert.ok(
      ticksWhileLocked >= 10,
      `1.5 秒写锁期间主进程事件循环应持续前进，实际仅完成 ${ticksWhileLocked} 次 20ms 心跳（最大停顿 ${maxLagMs.toFixed(1)}ms）`,
    );

    // 核对全部写入 100% 落盘且无丢失
    const titles = store.sessions(ws.id).map(s => s.title).sort();
    assert.deepEqual(titles, ['s1', 's2', 's3']);
    for (const [key, expected] of [['w1', '10'], ['w2', '20'], ['w3', '30']]) {
      const row = store.get('SELECT value_json AS v FROM app_settings WHERE key=?', key);
      assert.equal(row?.v, expected);
    }
    console.log(
      `DB_WRITER_LOCK_BENCH: ticksWhileLocked=${ticksWhileLocked}, maxLagMs=${maxLagMs.toFixed(1)}`,
    );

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
  const busyEvents = [];
  const writer = new DatabaseWriter(home, {
    busyTimeoutMs: 50,
    maxWaitMs: 10_000,
    onBusy: event => {
      busyEvents.push({ ...event, at: Date.now() });
      if (busyEvents.length > 200) busyEvents.shift();
    },
  });
  try {
    const ws = store.createWorkspace({ name: 'lock-router-ws', kind: 'coding', rootPath: wsDir });
    const session = store.createSession({ workspaceId: ws.id, scene: 'coding', title: 'router-lock' });

    const sseEvents = [];
    const stages = [];
    let turnCompletedDbReady = false;
    const turnTerminalSignal = Promise.withResolvers();
    const mark = name => stages.push({ name, at: new Date().toISOString() });
    const snapshot = () => JSON.stringify({
      sseEvents: sseEvents.map(event => ({
        type: event.type,
        code: event.data?.code,
        message: event.data?.message,
        turnId: event.data?.turnId,
      })),
      stages,
      busyEvents: busyEvents.slice(-30),
      databaseEvents: store.events(session.id).map(event => ({ type: event.type, id: event.id })),
    });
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
      if (type === 'turn_completed' || type === 'turn_error') {
        turnTerminalSignal.resolve({ type, data, eventId });
      }
    };

    let maxLagMs = 0;
    let lockHeld = false;
    let ticksWhileLocked = 0;
    let lastTick = performance.now();
    const monitor = setInterval(() => {
      const now = performance.now();
      const lag = now - lastTick - 20;
      if (lag > maxLagMs) maxLagMs = lag;
      if (lockHeld) ticksWhileLocked++;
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
        // 外部连接默认 busy_timeout=0；适配器启动时写入 Worker 可能仍在提交交接事件，
        // 因此异步退避重试取锁，既不阻塞主线程也不把测试自身的抢锁冲突算成轮次失败。
        const acquireExclusiveLock = async () => {
          const deadline = Date.now() + 5_000;
          for (;;) {
            let began = false;
            try {
              locker.exec('BEGIN EXCLUSIVE');
              began = true;
              locker.prepare("INSERT INTO app_settings(key, value_json) VALUES('router_lock', '1')").run();
              return;
            } catch (error) {
              if (began) {
                try { locker.exec('ROLLBACK'); } catch { /* 事务已结束 */ }
              }
              if (!isSqliteBusyError(error)) {
                stages.push({ name: 'lock_acquire_failed', code: error?.code, errcode: error?.errcode, message: error?.message });
                throw error;
              }
              if (Date.now() >= deadline) {
                stages.push({ name: 'lock_acquire_timeout', code: error?.code, errcode: error?.errcode, message: error?.message });
                throw error;
              }
              await delay(5);
            }
          }
        };
        callbacks.bind('ext-lock-1');
        callbacks.delivered();
        mark('adapter_started');
        // 在轮次进行中持有 1.5s 排他写锁，复现实时事件并发落库时的锁竞争压测。
        await acquireExclusiveLock();
        lockHeld = true;
        mark('lock_acquired');
        const releaseLock = delay(1500).then(() => {
          mark('lock_release_started');
          locker.exec('COMMIT');
          mark('lock_released');
          lockHeld = false;
        });
        callbacks.emit('tool_call', { callId: 'c1', toolName: 'read_file', args: { path: 'a.txt' }, riskLevel: 'L1' });
        callbacks.emit('tool_result', { callId: 'c1', toolName: 'read_file', ok: true, summary: 'ok', output: 'hello', durationMs: 5 });
        mark('approval_requested');
        const approved = await callbacks.approve({
          callId: 'c2', toolName: 'run_shell', riskLevel: 'L3', commandOrPath: 'python3 -c "print(1)"',
          guardrail: 'force_confirm', allowSession: false,
        });
        mark('approval_resolved');
        assert.equal(approved, true);
        callbacks.emit('tool_call', { callId: 'c2', toolName: 'run_shell', args: { command: 'python3 -c "print(1)"' }, riskLevel: 'L3' });
        callbacks.emit('tool_result', { callId: 'c2', toolName: 'run_shell', ok: true, summary: 'ok', output: '1', durationMs: 8 });
        callbacks.emit('text_delta', { delta: '写锁测试完成' });
        mark('adapter_waiting_lock_release');
        await releaseLock;
        mark('adapter_completed');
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
      titles: { schedule() {}, prime() {}, waitIdle: async () => {} },
    });

    const started = router.start(session.id, { content: '测试写锁', harnessId: 'pi' });
    await started.ready;
    try {
      const terminal = await Promise.race([
        turnTerminalSignal.promise,
        delay(15_000).then(() => null),
      ]);
      assert.ok(terminal, `等待轮次终态超时：${snapshot()}`);
      assert.equal(terminal.type, 'turn_completed', snapshot());
    } finally {
      clearInterval(monitor);
    }

    assert.equal(
      sseEvents.some(e => e.type === 'turn_completed'),
      true,
      `应收到 turn_completed SSE 事件，实际收到: ${JSON.stringify(sseEvents.map(e => ({ type: e.type, code: e.data?.code, message: e.data?.message })))}`,
    );
    assert.equal(turnCompletedDbReady, true, 'turn_completed 推送时整轮终态与正文应已落盘');
    assert.ok(
      ticksWhileLocked >= 10,
      `1.5 秒写锁期间主进程事件循环应持续前进，实际仅完成 ${ticksWhileLocked} 次 20ms 心跳（最大停顿 ${maxLagMs.toFixed(1)}ms）`,
    );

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

function testRouter(store, writer, home, adapter, gate, sseEvents) {
  return new SessionRouter({
    store, writer,
    native: {
      id: 'creaone-native',
      loop: { isActive: () => false, close: async () => {}, forget: () => {}, recordSnapshot: () => {} },
      select: () => { throw new Error('unused'); },
    },
    registry: {
      get: () => adapter, retain: () => () => {},
      resolveExecutable: () => process.execPath, resolveExecutableAsync: async () => process.execPath,
      cachedInfo: () => undefined, modelContextWindow: () => undefined, rememberContextWindow: () => {},
    },
    checkpoints: { captureBefore: async () => null, captureAfter: async () => null, coversPath: () => false },
    snapshots: { home, watchExternal: () => () => null, settleCheckpoint: () => {} },
    gate,
    publish: (type, data, _r, eventId) => sseEvents.push({ type, data, eventId }),
    titles: { schedule() {}, prime() {}, waitIdle: async () => {} },
  });
}

test('单条 tool_result 持久写入失败时禁止写入或发布 turn_completed，必须如实标记 turn_error', { timeout: 20_000 }, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'creaone-router-fail-')));
  const wsDir = realpathSync(mkdtempSync(join(tmpdir(), 'creaone-router-fail-ws-')));
  const store = new Store(home);
  const writer = new DatabaseWriter(home, { busyTimeoutMs: 50, maxWaitMs: 5_000 });
  try {
    const ws = store.createWorkspace({ name: 'fail-ws', kind: 'coding', rootPath: wsDir });
    const session = store.createSession({ workspaceId: ws.id, scene: 'coding', title: 'tool-result-fail' });

    // 注入永久触发器：仅拦截 tool_result 写入，模拟单条工具结果落盘失败
    store.run(`CREATE TRIGGER fail_tool_result BEFORE INSERT ON events
      WHEN NEW.type = 'tool_result'
      BEGIN SELECT RAISE(ABORT, 'simulated tool_result failure'); END`);

    const sseEvents = [];
    const gate = persistentPermissionGate(store, (type, data, _r, eventId) => {
      sseEvents.push({ type, data, eventId });
    }, undefined, writer);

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
        callbacks.bind('ext-fail-1');
        callbacks.delivered();
        callbacks.emit('tool_call', { callId: 'c1', toolName: 'read_file', args: { path: 'a.txt' }, riskLevel: 'L1' });
        callbacks.emit('tool_result', { callId: 'c1', toolName: 'read_file', ok: true, summary: 'ok', output: 'hello', durationMs: 5 });
        callbacks.emit('text_delta', { delta: '尝试完成' });
      },
    };

    const router = testRouter(store, writer, home, adapter, gate, sseEvents);
    const started = router.start(session.id, { content: '测试持久化失败拦截', harnessId: 'pi' });
    await started.ready;
    for (let i = 0; i < 250 && !sseEvents.some(e => e.type === 'turn_error' || e.type === 'turn_completed'); i++) {
      await delay(20);
    }

    assert.equal(sseEvents.some(e => e.type === 'turn_completed'), false, 'tool_result 失败时严禁发布 turn_completed');
    const errEvent = sseEvents.find(e => e.type === 'turn_error');
    assert.ok(errEvent, '必须发布 turn_error');
    assert.match(errEvent.data.message, /持久化失败/u);
    assert.match(errEvent.data.message, /tool_result/u);

    const dbEvents = store.events(session.id);
    assert.equal(dbEvents.some(ev => ev.type === 'turn_completed'), false, '数据库严禁写入 turn_completed');
    assert.equal(dbEvents.some(ev => ev.type === 'turn_error'), true, '数据库必须如实记录 turn_error');
  } finally {
    await writer.close().catch(() => {});
    store.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('单条 tool_result 瞬时写入失败经安全重试自愈后正常完成且事件幂等不重复', { timeout: 20_000 }, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'creaone-router-retry-')));
  const wsDir = realpathSync(mkdtempSync(join(tmpdir(), 'creaone-router-retry-ws-')));
  const store = new Store(home);
  const writer = new DatabaseWriter(home, { busyTimeoutMs: 50, maxWaitMs: 5_000 });
  try {
    const ws = store.createWorkspace({ name: 'retry-ws', kind: 'coding', rootPath: wsDir });
    const session = store.createSession({ workspaceId: ws.id, scene: 'coding', title: 'tool-result-retry' });

    // 仅拦截第一次 tool_result 插入，模拟可恢复的瞬时写失败
    store.run(`CREATE TABLE test_fail_once(flag INTEGER PRIMARY KEY);
      CREATE TRIGGER fail_tool_result_once BEFORE INSERT ON events
      WHEN NEW.type = 'tool_result' AND NOT EXISTS (SELECT 1 FROM test_fail_once WHERE flag = 1)
      BEGIN SELECT RAISE(ABORT, 'transient tool_result error'); END`);

    const sseEvents = [];
    const gate = persistentPermissionGate(store, (type, data, _r, eventId) => {
      sseEvents.push({ type, data, eventId });
    }, undefined, writer);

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
        callbacks.bind('ext-retry-1');
        callbacks.delivered();
        callbacks.emit('tool_call', { callId: 'c1', toolName: 'read_file', args: { path: 'a.txt' }, riskLevel: 'L1' });
        callbacks.emit('tool_result', { callId: 'c1', toolName: 'read_file', ok: true, summary: 'ok', output: 'hello', durationMs: 5 });
        // 首次写入失败进入后台后，放行重试
        await delay(120);
        store.run('INSERT INTO test_fail_once(flag) VALUES(1)');
        callbacks.emit('text_delta', { delta: '重试自愈完成' });
      },
    };

    const router = new SessionRouter({
      store, writer,
      native: {
        id: 'creaone-native',
        loop: { isActive: () => false, close: async () => {}, forget: () => {}, recordSnapshot: () => {} },
        select: () => { throw new Error('unused'); },
      },
      registry: {
        get: () => adapter, retain: () => () => {},
        resolveExecutable: () => process.execPath, resolveExecutableAsync: async () => process.execPath,
        cachedInfo: () => undefined, modelContextWindow: () => undefined, rememberContextWindow: () => {},
      },
      checkpoints: { captureBefore: async () => null, captureAfter: async () => null, coversPath: () => false },
      snapshots: { home, watchExternal: () => () => null, settleCheckpoint: () => {} },
      gate,
      publish: (type, data, _r, eventId) => sseEvents.push({ type, data, eventId }),
    titles: { schedule() {}, prime() {}, waitIdle: async () => {} },
    });

    const started = router.start(session.id, { content: '测试重试自愈', harnessId: 'pi' });
    await started.ready;
    for (let i = 0; i < 250 && !sseEvents.some(e => e.type === 'turn_error' || e.type === 'turn_completed'); i++) {
      await delay(20);
    }

    assert.equal(sseEvents.some(e => e.type === 'turn_error'), false, '瞬时失败重试成功后不应误报 turn_error');
    assert.equal(sseEvents.some(e => e.type === 'turn_completed'), true, '瞬时失败自愈后应正常完成');

    const dbEvents = store.events(session.id);
    const toolResults = dbEvents.filter(ev => ev.type === 'tool_result');
    assert.equal(toolResults.length, 1, '幂等重试后数据库必须恰好只有 1 条 tool_result');
    const sseToolResult = sseEvents.find(ev => ev.type === 'tool_result');
    assert.equal(toolResults[0].id, sseToolResult.eventId, '重试落库的 eventId 必须与 SSE 一致');
    assert.equal(dbEvents.some(ev => ev.type === 'turn_completed'), true);
  } finally {
    await writer.close().catch(() => {});
    store.close();
    rmSync(home, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('DatabaseWriter.flush 支持 throwOnError 向上传播后台写入失败', { timeout: 15_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-flush-throw-'));
  const store = new Store(home);
  const writer = new DatabaseWriter(home, { busyTimeoutMs: 50, maxWaitMs: 5_000 });
  try {
    const ws = store.createWorkspace({ name: 'flush-ws', kind: 'personal' });
    const session = store.createSession({ workspaceId: ws.id, title: 'flush-error' });
    store.run(`CREATE TRIGGER fail_append BEFORE INSERT ON events
      WHEN NEW.type = 'custom_fail'
      BEGIN SELECT RAISE(ABORT, 'flush boom'); END`);
    writer.enqueueAppend(session.id, 'system', 'custom_fail', { turnId: 't-flush' });
    await assert.rejects(
      () => writer.flush(session.id, { throwOnError: true }),
      error => error?.code === 50001,
    );
    // 错误消费后再次 flush 不再重复抛出
    await writer.flush(session.id, { throwOnError: true });
  } finally {
    await writer.close().catch(() => {});
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});

for (const [name, blocked, newer, missingStart] of [
  ['外部引擎 turn_completed 回滚后补写正文和失败终态', false, false],
  ['终态持续不可写时任务中心立即显示失败，恢复后自动补写一次', true, false],
  ['旧轮次延迟补写不覆盖新轮次的任务状态与中断恢复', true, true],
  ['本轮开始与终态均写入失败时不沿用上一轮成功状态', true, false, true],
]) {
  test(name, { timeout: 10_000 }, async t => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'creaone-terminal-')));
    const store = new Store(home);
    const writer = new DatabaseWriter(home);
    t.after(async () => {
      await writer.close();
      store.close();
      rmSync(home, { recursive: true, force: true });
    });
    const ws = store.createWorkspace({ name: 'terminal', kind: 'personal' });
    const { id } = store.createSession({ workspaceId: ws.id, title: 'terminal' });
    if (missingStart) {
      store.append(id, 'system', 'turn_completed', { sessionId: id, turnId: 'previous', finishReason: 'stop' });
      store.run(`CREATE TRIGGER fail_start BEFORE INSERT ON events WHEN NEW.type = 'turn_started'
        BEGIN SELECT RAISE(ABORT, 'start failure'); END`);
    }
    store.run(`CREATE TRIGGER fail_terminal BEFORE INSERT ON events
      WHEN NEW.type = 'turn_completed' ${blocked ? "OR NEW.type = 'turn_error'" : ""}
      BEGIN SELECT RAISE(ABORT, 'terminal failure'); END`);
    const events = [];
    const adapter = {
      id: 'pi', name: 'PI', kind: 'builtin',
      capabilities: { supportsResume: true, supportsStreaming: true, supportsTools: true },
      run: async (_req, callbacks) => {
        callbacks.bind('terminal-ext');
        callbacks.delivered();
        callbacks.emit('reasoning_delta', { delta: '检查' });
        callbacks.emit('text_delta', { delta: '保留这段回复' });
      },
    };
    const router = testRouter(store, writer, home, adapter, persistentPermissionGate(store, () => {}, undefined, writer), events);
    const { turnId, ready } = router.start(id, { content: '测试终态', harnessId: 'pi' });
    await ready;
    for (let i = 0; i < 200 && router.isActive(id); i++) await delay(10);
    const terminal = () => events.filter(e => ['turn_completed', 'turn_error'].includes(e.type));
    assert.deepEqual(terminal().map(e => e.type), ['turn_error']);
    const activity = () => store.sessionActivity().find(row => row.sessionId === id).status;
    assert.equal(activity(), 'failed');
    if (blocked) {
      assert.equal(store.events(id).some(e => e.payload.turnId === turnId &&
        ['turn_error', 'turn_completed', 'assistant_message'].includes(e.type)), false);
      if (newer) {
        store.append(id, 'system', 'turn_started', { sessionId: id, turnId: 'next' });
        assert.equal(activity(), 'running');
      }
      store.run('DROP TRIGGER fail_terminal');
      for (let i = 0; i < 200 && store.pendingTurnErrors.has(id); i++) await delay(10);
    }
    const saved = store.events(id).filter(e => e.payload.turnId === turnId);
    assert.deepEqual(saved.slice(-3).map(e => e.type), ['reasoning_delta', 'assistant_message', 'turn_error']);
    assert.equal(saved.filter(e => e.type === 'assistant_message').length, 1);
    assert.equal(saved.at(-2).payload.content, '保留这段回复');
    assert.equal(saved.at(-1).id, terminal()[0].eventId);
    assert.equal(saved.some(e => e.type === 'turn_completed'), false);
    assert.equal(terminal().length, 1);
    assert.equal(store.pendingTurnErrors.size, 0);
    assert.equal(activity(), newer ? 'running' : 'failed');
    assert.deepEqual(store.unfinishedTurns().map(row => row.turnId), newer ? ['next'] : []);
  });
}

test('提交已落库但 Worker 丢失回执时，原位纠正终态且不重复正文', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-terminal-reply-'));
  const store = new Store(home);
  const writer = new DatabaseWriter(home);
  t.after(async () => {
    await writer.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const { id } = store.createWorkspace({ name: 'lost-reply', kind: 'personal' });
  const session = store.createSession({ workspaceId: id, title: 'lost-reply' });
  const scope = { sessionId: session.id, turnId: 'lost-reply' };
  store.append(session.id, 'system', 'turn_started', scope);
  const run = writer.run.bind(writer);
  writer.run = async op => {
    const result = await run(op);
    if (op.type === 'commitTurnEvents') throw Error('lost reply');
    return result;
  };
  const result = await writer.commitTurn(store, { ...scope, finishReason: 'stop', stats: session.stats }, {
    events: [{ role: 'assistant', eventType: 'assistant_message', payload: { ...scope, content: '仅此一条' } }],
  });
  assert.ok(result.failure);
  const events = store.events(session.id);
  assert.deepEqual(events.map(e => e.type), ['turn_started', 'assistant_message', 'turn_error']);
  assert.equal(events.at(-1).id, result.eventId);
  assert.equal(result.createdAt, events.at(-1).createdAt, '回执丢失后补写 turn_error 仍须沿用提交时确定的终态时间');
});

test('正常提交返回的终态时间与真实落库事件一致', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-terminal-time-'));
  const store = new Store(home);
  const writer = new DatabaseWriter(home);
  t.after(async () => {
    await writer.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const { id } = store.createWorkspace({ name: 'terminal-time', kind: 'personal' });
  const session = store.createSession({ workspaceId: id, title: 'terminal-time' });
  const scope = { sessionId: session.id, turnId: 'terminal-time' };
  const result = await writer.commitTurn(store, {
    ...scope, stats: session.stats, finishReason: 'stop',
  }, { events: [] });
  const terminal = store.events(session.id).find(event => event.id === result.eventId);
  assert.equal(terminal?.type, 'turn_completed');
  assert.equal(terminal.createdAt, result.createdAt);
  assert.equal(terminal.payload.createdAt, result.createdAt, '实时载荷、重放帧和落库正文须共享同一结束时间');
});
