import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../electron/dist/src/storage/db.js';
import { taskHistoryRangeMs } from '../electron/dist/common/task-history.js';

const argument = (name, fallback) => {
  const prefix = '--' + name + '=';
  const value = process.argv.find(item => item.startsWith(prefix))?.slice(prefix.length);
  return value === undefined ? fallback : Number(value);
};
const count = Math.max(1, Math.min(50_000, Math.trunc(argument('count', 5_000))));
const runs = Math.max(1, Math.min(50, Math.trunc(argument('runs', 9))));
const home = mkdtempSync(join(tmpdir(), 'creaone-task-history-bench-'));
const round = value => +value.toFixed(2);
const percentile = (samples, ratio) => round(
  [...samples].sort((left, right) => left - right)[Math.max(0, Math.ceil(ratio * samples.length) - 1)]
);

const store = new Store(home);
try {
  const session = store.createSession({ workspaceId: 'personal', title: '任务历史压测' });
  const usage = JSON.stringify({
    elapsedMs: 1200, inputTokens: 10, outputTokens: 5, calls: 1,
    partialCalls: 0, tokenLimit: 0, timeLimitMs: 0
  });
  const now = Date.now();
  const stepMs = Math.max(1_000, Math.floor(taskHistoryRangeMs['30d'] / (count + 1)));
  store.transaction(() => {
    for (let index = 0; index < count; index++) {
      const turnId = 'history-bench-' + index;
      store.append(session.id, 'user', 'user_message', {
        turnId, content: 'Maven task ' + index
      });
      const eventId = store.append(session.id, 'system',
        index % 17 === 0 ? 'turn_error' : 'turn_completed',
        index % 17 === 0
          ? { turnId, message: 'timeout' }
          : { turnId, finishReason: 'stop' });
      store.run('UPDATE events SET created_at=? WHERE id=?',
        new Date(now - (index + 1) * stepMs).toISOString(), eventId);
      store.run('INSERT INTO task_usage(session_id,turn_id,usage_json) VALUES (?,?,?)',
        session.id, turnId, usage);
    }
  });

  const measure = (query, status) => {
    store.taskHistory('30d', now, undefined, query, status);
    const samples = [];
    for (let index = 0; index < runs; index++) {
      const started = performance.now();
      const history = store.taskHistory('30d', now, undefined, query, status);
      samples.push(performance.now() - started);
      assert.equal(history.summary.total, status === 'failed' ? Math.ceil(count / 17) : count);
      assert.ok(history.records.length <= 200);
    }
    return {
      medianMs: percentile(samples, 0.5),
      p95Ms: percentile(samples, 0.95),
      maxMs: round(Math.max(...samples))
    };
  };
  const measureExport = () => {
    const maxRecords = Math.min(count, 20_000);
    store.taskHistoryCsv('30d', now, 'maven', 'all', 'all', { maxRecords });
    const samples = [];
    for (let index = 0; index < runs; index++) {
      const started = performance.now();
      const exported = store.taskHistoryCsv('30d', now, 'maven', 'all', 'all', { maxRecords });
      samples.push(performance.now() - started);
      assert.equal(exported.records, maxRecords);
      assert.equal(exported.total, count);
      assert.equal(exported.truncated, maxRecords < count);
    }
    return {
      records: maxRecords,
      medianMs: percentile(samples, 0.5),
      p95Ms: percentile(samples, 0.95),
      maxMs: round(Math.max(...samples))
    };
  };
  const result = {
    tasks: count,
    runs,
    all: measure('', 'all'),
    search: measure('maven', 'all'),
    filtered: measure('maven', 'failed'),
    export: measureExport()
  };
  console.log(process.platform, process.arch, process.versions.node, JSON.stringify(result));
} finally {
  store.close();
  rmSync(home, { recursive: true, force: true });
}
