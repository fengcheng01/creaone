import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { createKeychain } from '../electron/keychain.ts';
import { startRuntime } from '../src/runtime/server.ts';
import { listenLoopback } from '../src/platform/loopback.ts';

// 真实端到端验证：真实 startRuntime + 真实 HTTP 模型 + 真实 SSE。
// 模型每次回答上报约 120k prompt tokens，使上下文占用越过 75% 自动压缩门槛；
// 摘要模型有固定延迟，用来对比「后台预生成」开关打开/关闭时，
// 真正需要压缩的那一轮是否还要同步等一次摘要模型。

const CONTEXT_TOKENS = 120_000; // 上报的输入 token，约占 128k 窗口的 94%
const SUMMARY_DELAY_MS = 400;

function stream(response) {
  return (async function* () {
    assert.equal(response.status, 200);
    let buffer = '';
    for await (const text of response.body.pipeThrough(new TextDecoderStream())) {
      buffer += text;
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const type = frame.match(/^event: (.+)$/mu)?.[1];
        const data = frame.match(/^data: (.+)$/mu)?.[1];
        if (type && data) yield { type, data: JSON.parse(data) };
      }
    }
  })();
}

async function startHttpModel() {
  const summaryTimes = [];
  const summaryDoneTimes = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'primary' }, { id: 'utility' }] }));
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const isSummary = body.messages?.some(message =>
      message.role === 'system' && typeof message.content === 'string' && message.content.includes('结构化摘要'));
    if (!body.stream) {
      if (isSummary) {
        summaryTimes.push(performance.now());
        await delay(SUMMARY_DELAY_MS);
        summaryDoneTimes.push(performance.now());
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ id: 'sum', created: 1, model: body.model, object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: '已完成任务、关键结论与待办约束。' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 } }));
      } else {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ id: 'chat', created: 1, model: body.model, object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: '已处理' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 } }));
      }
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const base = { id: 'chat', created: 1, model: body.model };
    const write = (delta, finish = null, usage) => res.write('data: ' + JSON.stringify({
      ...base, object: 'chat.completion.chunk', choices: delta ? [{ index: 0, delta, finish_reason: finish }] : [], usage,
    }) + '\n\n');
    write({ role: 'assistant' });
    write({ content: '收到，继续处理。' });
    write({}, 'stop');
    write(null, null, { prompt_tokens: CONTEXT_TOKENS, completion_tokens: 8, total_tokens: CONTEXT_TOKENS + 8,
      prompt_tokens_details: { cached_tokens: 0 } });
    res.end('data: [DONE]\n\n');
  });
  await listenLoopback(server);
  return {
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    summaryTimes,
    summaryDoneTimes,
    async close() { const done = once(server, 'close'); server.close(); server.closeAllConnections(); await done; },
  };
}

function makeApi(raw, endpoint, token) {
  return async (path, method = 'GET', body) => {
    const response = await raw(path, method, body);
    const result = await response.json();
    assert.equal(result.code, 0, JSON.stringify(result));
    return result.data;
  };
}

async function runMode(enabled) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-bg-verify-')));
  const model = await startHttpModel();
  let runtime;
  try {
    runtime = await startRuntime({ host: createKeychain(), home });
    const { baseUrl, token } = runtime.config;
    const endpoint = baseUrl.endsWith('/api/v1') ? baseUrl : baseUrl + '/api/v1';
    const raw = (path, method = 'GET', body) => fetch(endpoint + path, { method,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) });
    const api = makeApi(raw, endpoint, token);

    await api('/models', 'POST', { name: '验证主模型', apiType: 'openai-compatible', baseUrl: model.baseUrl,
      apiKey: 'verify-secret', models: ['primary'], isDefault: true });
    await api('/app/agent/config', 'PATCH', { defaultHarnessId: 'creaone-native', backgroundSummaryEnabled: enabled });
    const workspace = await api('/workspaces', 'POST', { name: '验证工作区', kind: 'coding', rootPath: home });
    const session = await api('/sessions', 'POST', { workspaceId: workspace.id });
    const route = '/sessions/' + session.id;

    const runTurn = async content => {
      const streamResponse = await raw(route + '/stream');
      assert.equal(streamResponse.status, 200);
      const frames = stream(streamResponse);
      const sendAt = performance.now();
      const { turnId } = await api(route + '/messages', 'POST', { content });
      let firstTokenAt;
      let completed;
      for await (const { type, data } of frames) {
        if (data.turnId !== turnId) continue;
        if (type === 'text_delta' && firstTokenAt === undefined) firstTokenAt = performance.now();
        if (type === 'turn_error') throw new Error('turn_error: ' + JSON.stringify(data));
        if (type === 'turn_completed') { completed = data; break; }
      }
      return { turnId, sendAt, firstTokenMs: firstTokenAt ? +(firstTokenAt - sendAt).toFixed(1) : null, completed };
    };

    // 第 1、2 轮：正常生成，累计到 4 条历史并拉高上下文占用。
    await runTurn('第一轮：读取并说明当前实现。');
    await runTurn('第二轮：继续补充关键结论。');

    // 若开启后台摘要，应在第 2 轮结束后异步生成一份摘要。
    if (enabled) {
      const deadline = Date.now() + 6000;
      while (model.summaryDoneTimes.length < 1 && Date.now() < deadline) await delay(25);
      assert.ok(model.summaryDoneTimes.length >= 1, '开启后台摘要后，第 2 轮结束应完成预生成摘要');
    }

    const summariesBeforeCompactionTurn = model.summaryTimes.length;
    // 第 3 轮：历史 ≥ 4 且占用 ≥ 75%，触发自动压缩。
    const compactionTurn = await runTurn('第三轮：进入需要压缩上下文的长任务。');
    const summariesDuringCompactionTurn = model.summaryTimes.filter(t => t >= compactionTurn.sendAt).length;
    const db = new DatabaseSync(join(home, 'creaone.sqlite'), { readOnly: true });
    const row = db.prepare('SELECT summary_text AS summaryText, compacted_before_seq AS compactedBeforeSeq, stats_json AS statsJson FROM sessions WHERE id=?').get(session.id);
    db.close();
    const stats = JSON.parse(row.statsJson);

    return {
      enabled,
      summariesBeforeCompactionTurn,
      summariesDuringCompactionTurn,
      compactionFirstTokenMs: compactionTurn.firstTokenMs,
      compactedBeforeSeq: row.compactedBeforeSeq,
      lastContextTokens: stats.lastContextTokens,
      contextWindow: stats.contextWindow,
    };
  } finally {
    await runtime?.close();
    await model.close();
    rmSync(home, { recursive: true, force: true });
  }
}

const off = await runMode(false);
const on = await runMode(true);

console.log('后台摘要真实端到端验证（真实 runtime + HTTP 模型 + SSE，摘要延迟 ' + SUMMARY_DELAY_MS + 'ms）\n');
console.log('项目'.padEnd(30) + '关闭'.padEnd(18) + '开启');
const row = (label, a, b) => console.log(label.padEnd(30) + String(a).padEnd(18) + String(b));
row('压缩轮触发同步摘要次数', off.summariesDuringCompactionTurn, on.summariesDuringCompactionTurn);
row('压缩轮首字耗时(ms)', off.compactionFirstTokenMs, on.compactionFirstTokenMs);
row('会话 compactedBeforeSeq', off.compactedBeforeSeq, on.compactedBeforeSeq);
row('上下文占用/窗口', `${off.lastContextTokens}/${off.contextWindow}`, `${on.lastContextTokens}/${on.contextWindow}`);

let ok = true;
const check = (cond, message) => { if (!cond) { ok = false; console.error('✗ ' + message); } };
check(off.summariesDuringCompactionTurn >= 1, '关闭时应由压缩轮同步生成摘要');
check(on.summariesDuringCompactionTurn === 0, '开启时应复用后台摘要，压缩轮不再同步生成摘要');
check(on.summariesBeforeCompactionTurn >= 1, '开启时第 2 轮结束应已预生成摘要');
check(off.compactedBeforeSeq > 0 && on.compactedBeforeSeq > 0, '两种模式都应完成压缩');
check(on.compactionFirstTokenMs !== null && off.compactionFirstTokenMs !== null
  && on.compactionFirstTokenMs < off.compactionFirstTokenMs, '开启后台摘要后压缩轮首字应更快');

if (!ok) { console.error('\n验证未通过'); process.exit(1); }
console.log('\n验证通过：后台预生成摘要被真实复用，压缩轮不再同步等待摘要模型。');
