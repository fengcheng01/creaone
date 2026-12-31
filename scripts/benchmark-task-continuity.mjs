import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseWriter } from '../src/storage/database-writer.ts';
import { Store } from '../src/storage/db.ts';
import { EventStreams } from '../src/runtime/event-stream.ts';

const requested = process.argv.find(value => value.startsWith('--calls='))?.slice(8);
const counts = (requested ?? '100,500,1000').split(',').map(Number)
  .filter(value => Number.isSafeInteger(value) && value > 0);
assert.ok(counts.length > 0, '--calls must contain positive integers');

const round = value => +value.toFixed(2);
const cpuMs = start => {
  const usage = process.cpuUsage(start);
  return round((usage.user + usage.system) / 1_000);
};

class SseSink {
  writableLength = 0;
  destroyed = false;
  writableEnded = false;
  bytes = 0;
  maxFrameBytes = 0;
  tail = '';

  writeHead() {}
  flushHeaders() {}
  on() { return this; }
  once() { return this; }
  off() { return this; }
  end() { this.writableEnded = true; }

  write(chunk) {
    const text = String(chunk);
    const bytes = Buffer.byteLength(text);
    this.bytes += bytes;
    this.maxFrameBytes = Math.max(this.maxFrameBytes, bytes);
    this.tail = (this.tail + text).slice(-2_048);
    return true;
  }
}

const results = [];
for (const calls of counts) {
  const home = mkdtempSync(join(tmpdir(), 'creaone-continuity-bench-'));
  const store = new Store(home);
  const session = store.createSession({ workspaceId: 'personal', title: 'continuity-bench' });
  const writer = new DatabaseWriter(home);
  try {
    const memoryBefore = process.memoryUsage();
    let heapPeak = memoryBefore.heapUsed;
    let rssPeak = memoryBefore.rss;
    const cpuBefore = process.cpuUsage();
    const started = performance.now();
    for (let index = 0; index < calls; index += 1) {
      const callId = 'bench-' + index;
      writer.enqueueAppend(session.id, 'tool', 'tool_call', {
        sessionId: session.id, turnId: 'bench-turn', callId, toolName: 'run_shell',
        args: { command: 'printf run-' + index },
      });
      writer.enqueueAppend(session.id, 'tool', 'tool_result', {
        sessionId: session.id, turnId: 'bench-turn', callId, toolName: 'run_shell', ok: true,
        output: { exitCode: 0, stdout: 'evidence-' + index + '-' + 'x'.repeat(4_096) },
      });
    }
    const flushing = writer.flush(undefined, { throwOnError: true });
    let flushed = false;
    flushing.then(() => { flushed = true; }, () => { flushed = true; });
    while (!flushed) {
      const memory = process.memoryUsage();
      heapPeak = Math.max(heapPeak, memory.heapUsed);
      rssPeak = Math.max(rssPeak, memory.rss);
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    await flushing;
    const memoryAfter = process.memoryUsage();
    heapPeak = Math.max(heapPeak, memoryAfter.heapUsed);
    rssPeak = Math.max(rssPeak, memoryAfter.rss);
    const persistedMs = performance.now() - started;
    const persistCpuMs = cpuMs(cpuBefore);

    const eventCount = store.get(
      'SELECT count(*) AS count FROM events WHERE session_id=?', session.id,
    ).count;
    assert.equal(eventCount, calls * 2);
    const historyStarted = performance.now();
    const history = store.workbenchEvents(session.id);
    const historyMs = performance.now() - historyStarted;
    const serializedHistory = JSON.stringify(history);
    assert.match(serializedHistory, new RegExp('evidence-' + (calls - 1) + '-'));

    const streams = new EventStreams();
    const sink = new SseSink();
    streams.connect(session.id, sink);
    const sseCpuBefore = process.cpuUsage();
    const sseStarted = performance.now();
    let maxPublishMs = 0;
    for (let index = 0; index < calls; index += 1) {
      const callStarted = performance.now();
      streams.publish('tool_call', {
        sessionId: session.id, turnId: 'bench-turn', callId: 'sse-' + index,
        toolName: 'run_shell', args: { command: 'printf run-' + index },
      });
      streams.publish('tool_result', {
        sessionId: session.id, turnId: 'bench-turn', callId: 'sse-' + index,
        toolName: 'run_shell', ok: true,
        output: { exitCode: 0, stdout: 'evidence-' + index + '-' + 'x'.repeat(4_096) },
      });
      maxPublishMs = Math.max(maxPublishMs, performance.now() - callStarted);
    }
    const replyChunks = 4_096;
    for (let index = 0; index < replyChunks; index += 1) {
      const chunkStarted = performance.now();
      streams.publish('text_delta', {
        sessionId: session.id, turnId: 'reply-turn',
        delta: (index === replyChunks - 1 ? 'FINAL-MARKER-' : '') + 'r'.repeat(511),
      });
      maxPublishMs = Math.max(maxPublishMs, performance.now() - chunkStarted);
    }
    const sseMs = performance.now() - sseStarted;
    const sseCpuMs = cpuMs(sseCpuBefore);
    assert.match(sink.tail, /FINAL-MARKER-/u, '有界 SSE 缓冲不得丢失当前连接的末段流式回复');
    streams.forget(session.id);

    results.push({
      calls,
      events: eventCount,
      persistMs: round(persistedMs),
      persistCpuMs,
      heapPeakDeltaMB: round((heapPeak - memoryBefore.heapUsed) / 1_048_576),
      rssPeakDeltaMB: round((rssPeak - memoryBefore.rss) / 1_048_576),
      historyMs: round(historyMs),
      serializedHistoryMB: round(Buffer.byteLength(serializedHistory) / 1_048_576),
      sseToolEvents: calls * 2,
      sseReplyChunks: replyChunks,
      sseMs: round(sseMs),
      sseCpuMs,
      sseBytesMB: round(sink.bytes / 1_048_576),
      maxPublishMs: round(maxPublishMs),
      sseMaxFrameBytes: sink.maxFrameBytes,
    });
  } finally {
    await writer.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
}

console.log(JSON.stringify({
  platform: process.platform,
  arch: process.arch,
  node: process.versions.node,
  results,
}, null, 2));
