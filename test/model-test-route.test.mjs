import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { listenLoopback } from '../src/platform/loopback.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { createKeychain } from '../electron/keychain.ts';

const verdicts = report => Object.fromEntries(
  Object.entries(report.phases).map(([phase, result]) => [phase, result.verdict + (result.error ? ':' + result.error.kind : '')]));
const chunk = choices => 'data: ' + JSON.stringify({
  id: 'c', object: 'chat.completion.chunk', created: 1, model: 'echo', choices,
}) + '\n\n';

test('模型测试按连接、协议与模型分别报告三个阶段，回复预览抹掉密钥，入参不合法时给出明确错误', { timeout: 20_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-model-test-ok-')));
  const secret = 'sk-preview-secret';
  // 模型把收到的凭证原样回显，验证回复预览与整份结果都不会带出密钥。
  const echo = createServer(async (req, res) => {
    let raw = '';
    for await (const data of req) raw += data;
    const body = JSON.parse(raw);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (body.messages.at(-1).role === 'tool') {
      res.write(chunk([{ index: 0, delta: { role: 'assistant', content: 'pong ' + req.headers.authorization }, finish_reason: null }]));
      res.write(chunk([{ index: 0, delta: {}, finish_reason: 'stop' }]));
    } else {
      res.write(chunk([{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function',
        function: { name: 'creaone_ping', arguments: '{"ok":true}' } }] }, finish_reason: null }]));
      res.write(chunk([{ index: 0, delta: {}, finish_reason: 'tool_calls' }]));
    }
    res.end('data: [DONE]\n\n');
  });
  await listenLoopback(echo);
  let runtime;
  t.after(async () => {
    await runtime?.close();
    echo.closeAllConnections();
    await new Promise(resolve => echo.close(resolve));
    rmSync(home, { recursive: true, force: true });
  });
  runtime = await startRuntime({ host: createKeychain(), home });
  const api = async (path, method, body) => {
    const res = await fetch(runtime.config.baseUrl + path, {
      method, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
      headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
    });
    return res.json();
  };
  const provider = (await api('/models', 'POST', { name: '回显模型', apiType: 'openai-compatible', models: ['echo', 'other'],
    baseUrl: 'http://127.0.0.1:' + echo.address().port + '/v1', apiKey: secret })).data;

  const ok = await api('/models/' + provider.id + '/test', 'POST', { modelId: 'echo' });
  assert.equal(ok.code, 0, ok.message);
  assert.deepEqual(verdicts(ok.data), { reachable: 'passed', streaming: 'passed', toolCalling: 'passed' });
  assert.equal(ok.data.replyPreview, 'pong Bearer ••••••••');
  assert.equal(typeof ok.data.latencyMs, 'number');
  assert.deepEqual(ok.data.target, {
    kind: 'provider', id: provider.id, protocol: 'openai-chat-completions', modelId: 'echo',
    endpoint: 'http://127.0.0.1:' + echo.address().port + '/v1',
  });
  // 结果只属于被测的那一个模型：上游链路通过也不代表各客户端已通过。
  assert.deepEqual(ok.data.clients.map(item => item.harness + ':' + item.status), [
    'claude-code:unverified', 'codex:unavailable', 'pi:unverified', 'mimo-code:unverified',
    'opencode:unverified', 'omp:unverified', 'deepseek-harness:unverified',
  ]);
  // 未传 modelId 时测第一个模型，同样抹除密钥，且整段响应里不出现明文。
  const first = await api('/models/' + provider.id + '/test', 'POST', {});
  assert.deepEqual(verdicts(first.data), { reachable: 'passed', streaming: 'passed', toolCalling: 'passed' });
  assert.equal(first.data.target.modelId, 'echo');
  assert.equal(JSON.stringify(first).includes(secret), false);
  assert.equal((await api('/models/' + provider.id + '/test', 'POST', { modelId: 'not-configured' })).code, 40001);
  assert.equal((await api('/models/missing/test', 'POST', {})).code, 40401);
  assert.equal((await api('/models/' + provider.id + '/test', 'POST', { modelId: 123 })).code, 40001);
});
