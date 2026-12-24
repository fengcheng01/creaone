import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../src/storage/db.ts';

test('超长会话（24 轮 × 250 个工具步）首屏受字节预算保护且活动明细可完整分批读取', { timeout: 30_000 }, () => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-history-budget-'));
  const store = new Store(home);
  try {
    const ws = store.createWorkspace({ name: 'budget-ws', kind: 'personal' });
    const session = store.createSession({ workspaceId: ws.id, title: 'mega-session' });
    const filler = '工具输出内容-'.repeat(120); // ~2 KiB/条

    store.transaction(() => {
      for (let round = 1; round <= 24; round++) {
        const turnId = `turn-${round}`;
        store.append(session.id, 'user', 'user_message', { turnId, content: `第 ${round} 轮任务` });
        for (let step = 1; step <= 250; step++) {
          const callId = `${turnId}-c${step}`;
          store.append(session.id, 'assistant', 'tool_call', {
            turnId, callId, toolName: 'read_file', args: { path: `src/file-${step}.ts` },
          });
          store.append(session.id, 'tool', 'tool_result', {
            turnId, callId, toolName: 'read_file', ok: step % 50 !== 0, output: filler,
          });
        }
        store.append(session.id, 'assistant', 'assistant_message', { turnId, content: `第 ${round} 轮总结完成` });
        store.append(session.id, 'system', 'turn_completed', { turnId });
      }
    });

    // 1. 紧凑首屏响应体积应远低于 15.1 MiB（目标 < 500 KiB）
    const started = performance.now();
    const page = store.historyPage(session.id, undefined, true);
    const elapsedMs = performance.now() - started;
    const jsonBytes = Buffer.byteLength(JSON.stringify(page));
    console.log(`HISTORY_BUDGET_BENCH: bytes=${jsonBytes} elapsedMs=${elapsedMs.toFixed(1)} deferredTurns=${Object.keys(page.deferredActivityTurns ?? {}).length}`);
    assert.ok(jsonBytes < 512 * 1024, `首屏紧凑响应应 < 512 KiB，实际 ${(jsonBytes / 1024).toFixed(1)} KiB`);
    assert.ok(page.deferredActivityTurns && Object.keys(page.deferredActivityTurns).length > 0);

    // 2. 延后轮次统计准确（每轮 250 步，其中 5 步失败，共 500 条工具事件）
    const latestMeta = page.deferredActivityTurns['turn-24'];
    assert.deepEqual(latestMeta, {
      totalSteps: 250,
      failedSteps: 5,
      totalEvents: 500,
      capabilities: { mcps: [], engineSkills: [], coveredCallIds: [] },
    });

    // 3. 通过 turnActivityPage 分批完整拉取某轮全部 500 条工具事件（250 步）
    const collected = [];
    let offset = 0;
    for (;;) {
      const batch = store.turnActivityPage(session.id, 'turn-24', offset, 80);
      assert.equal(batch.total, 500);
      collected.push(...batch.events);
      if (!batch.hasMore) break;
      offset += batch.events.length;
    }
    assert.equal(collected.length, 500);
    assert.equal(collected.filter(e => e.type === 'tool_call').length, 250);
    assert.equal(collected.filter(e => e.type === 'tool_result').length, 250);

    // 4. 数据库原始记录毫发无损（24 * (1 + 500 + 2) = 12072 条）
    const totalRaw = store.get('SELECT count(*) AS count FROM events WHERE session_id=?', session.id)?.count;
    assert.equal(Number(totalRaw), 24 * 503);
  } finally {
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});
