#!/usr/bin/env node
/**
 * 引导状态条快照成本基准：比较「读取全部未确认记录的完整 input_json」与
 * 「已了结且不展示正文的状态只读空正文」两种查询的耗时与快照 JSON 体积。
 * 只在本机临时数据库运行，不改动用户数据。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/storage/db.ts';
import { TurnInputOperations, payloadDigest } from '../src/storage/turn-input-operations.ts';
import { turnInputView } from '../src/runtime/turn-input.ts';

const longText = '长文本'.repeat(1400); // ~8.4 KiB UTF-8
const counts = { missed: 40, uncertain: 20, delivered: 400, committed: 200 };
const directory = mkdtempSync(join(tmpdir(), 'creaone-guidance-bench-'));
const store = new Store(directory);
try {
  const session = store.createSession({ workspaceId: 'personal', title: '引导快照基准', permissionMode: 'workspace' });
  const operations = new TurnInputOperations(store);
  const now = new Date().toISOString();
  let index = 0;
  const insertMany = (state, amount) => {
    for (let i = 0; i < amount; i += 1) {
      index += 1;
      operations.insert({
        requestId: `req-${state}-${index}`,
        sessionId: session.id,
        kind: 'guidance',
        targetTurnId: 'turn-bench',
        state,
        revision: 1,
        input: { content: `${state}-${index}-${longText}` },
        payloadHash: payloadDigest([state, index]),
        queueRevision: 0,
        routeRevision: '',
        channel: 'steer',
        createdAt: now,
        updatedAt: now,
      });
    }
  };
  for (const [state, amount] of Object.entries(counts)) insertMany(state, amount);

  const measure = (label, run) => {
    const samples = [];
    let snapshot = null;
    for (let i = 0; i < 7; i += 1) {
      const started = performance.now();
      snapshot = run();
      samples.push(performance.now() - started);
    }
    samples.sort((a, b) => a - b);
    const bytes = Buffer.byteLength(JSON.stringify(snapshot.map(item => turnInputView(item))));
    return { label, medianMs: samples[Math.floor(samples.length / 2)], p95Ms: samples.at(-1), bytes };
  };
  const full = () => operations.store.all(
    `SELECT session_id AS sessionId,request_id AS requestId,kind,target_turn_id AS targetTurnId,state,revision,
      input_json AS inputJson,payload_hash AS payloadHash,queue_revision AS queueRevision,route_revision AS routeRevision,
      new_turn_id AS newTurnId,reason_code AS reasonCode,message,channel,created_at AS createdAt,updated_at AS updatedAt,
      acknowledged_at AS acknowledgedAt FROM turn_input_operations WHERE session_id=? AND acknowledged_at IS NULL ORDER BY rowid`,
    session.id).map(row => operations.decode(row));
  const optimized = () => operations.list(session.id);
  const results = [measure('读取完整 input_json（旧）', full), measure('只读必要正文（新）', optimized)];
  console.log(`记录数：${Object.values(counts).reduce((sum, value) => sum + value, 0)}，单条正文约 ${(Buffer.byteLength(longText) / 1024).toFixed(1)} KiB`);
  for (const row of results) {
    console.log(`${row.label}: 中位 ${row.medianMs.toFixed(2)} ms, p95 ${row.p95Ms.toFixed(2)} ms, 视图 JSON ${(row.bytes / 1024).toFixed(1)} KiB`);
  }
  console.log(`输入正文合计约 ${(Buffer.byteLength(longText) * Object.values(counts).reduce((sum, value) => sum + value, 0) / 1024 / 1024).toFixed(1)} MiB`);
} finally {
  store.close();
  rmSync(directory, { recursive: true, force: true });
}
