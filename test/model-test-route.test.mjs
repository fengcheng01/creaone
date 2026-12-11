import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { listenLoopback } from '../src/platform/loopback.ts';
import { startRuntime } from '../src/runtime/server.ts';
import { createKeychain } from '../electron/keychain.ts';

test('模型连通测试成功时返回回复预览并抹掉密钥，入参不合法时给出明确错误', { timeout: 20_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-model-test-ok-')));
  const secret = 'sk-preview-secret';
  // 模型把收到的凭证原样回显，验证回复预览与错误信息都不会带出密钥。
  const echo = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ id: 'completion', created: 1, object: 'chat.completion', model: JSON.parse(raw).model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'pong ' + req.headers.authorization }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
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
  assert.equal(ok.data.ok, true);
  assert.equal(ok.data.replyPreview, 'pong Bearer ••••••••');
  assert.equal(typeof ok.data.latencyMs, 'number');
  assert.equal((await api('/models/' + provider.id + '/test', 'POST', {})).data.ok, true);
  // 未传 modelId 时同样抹除密钥，且整段响应里不出现明文。
  assert.equal(JSON.stringify(await api('/models/' + provider.id + '/test', 'POST', {})).includes(secret), false);
  assert.equal((await api('/models/' + provider.id + '/test', 'POST', { modelId: 'not-configured' })).code, 40001);
  assert.equal((await api('/models/missing/test', 'POST', {})).code, 40401);
  assert.equal((await api('/models/' + provider.id + '/test', 'POST', { modelId: 123 })).code, 40001);
});
