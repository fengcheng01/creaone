/**
 * OMP + Magpie 模型共享数据流与本地模拟上游集成验收（零付费 Token）。
 * - 始终执行：未接入/已接入 Magpie 数据流、隐藏模型、无 API Key 直连与路由校验；
 * - 若本机已安装 `omp` CLI（如 macOS `/Users/tangh/.local/bin/omp` 或 Windows `%LOCALAPPDATA%\omp\omp.exe`），
 *   自动实跑受限 ACP 握手、选择 Magpie 模型与 `group/*` 路由组真实转发到本地模拟上游、重启续接、
 *   个人助手（Bot）、编排只读角色与写入型 Worker 硬拒绝、失败不回退原生模型。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createKeychain } from '../electron/keychain.ts';
import { OMP_ACP_ARGS } from '../src/runtime/harnesses/omp-acp.ts';
import { resolveHarnessExecutable } from '../src/runtime/harnesses/registry.ts';
import { startRuntime } from './runtime-test-support.mjs';

function sha256IfExists(file) {
  try {
    return existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : 'MISSING';
  } catch {
    return 'ERR';
  }
}

async function startMockMagpieServer() {
  const requests = [];
  let failAll = null;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let parsed = null;
    try { parsed = rawBody ? JSON.parse(rawBody) : null; } catch { /* 忽略 */ }
    requests.push({ method: req.method, url: req.url, headers: req.headers, body: parsed });

    if (req.method === 'GET' && req.url?.startsWith('/v1/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'qwen-local', object: 'model', owned_by: 'magpie' },
          { id: 'group/balanced', object: 'model', owned_by: 'magpie' },
        ],
      }));
      return;
    }

    if (req.method === 'POST' && req.url?.startsWith('/v1/chat/completions')) {
      if (failAll) {
        const { status, message } = failAll;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message, type: 'server_error' } }));
        return;
      }
      const model = parsed?.model || 'unknown';
      const replyText = `MOCK_MAGPIE_OK model=${model}`;
      if (parsed?.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.write(`data: ${JSON.stringify({
          id: 'chatcmpl-mock-1', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000),
          model, choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: null }],
        })}\n\n`);
        res.write(`data: ${JSON.stringify({
          id: 'chatcmpl-mock-1', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000),
          model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 },
        })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: 'chatcmpl-mock-1', object: 'chat.completion', model,
          choices: [{ index: 0, message: { role: 'assistant', content: replyText }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 },
        }));
      }
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    setFailAll: (value) => { failAll = value; },
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

async function until(check, message, attempts = 600) {
  for (let i = 0; i < attempts; i++) {
    const val = await check();
    if (val) return val;
    await delay(100);
  }
  assert.fail(message);
}

test('Magpie 数据流：未接入时隐藏，同步后免 API Key 暴露给 OMP 并支持隐藏模型状态', async t => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-omp-magpie-flow-')));
  const home = join(dir, 'home');
  const mock = await startMockMagpieServer();
  const host = createKeychain();
  const runtime = await startRuntime({ host, home, externalHarnesses: [] });
  t.after(async () => {
    await runtime.close();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const api = async (path, method = 'GET', body) => {
    const res = await fetch(runtime.config.baseUrl + path, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
    });
    const json = await res.json();
    assert.equal(json.code, 0, `${path}: ${json.message}`);
    return json.data;
  };

  // 1. 未同步 Magpie 时必须隐藏
  const before = await api('/agent-model-connections');
  assert.equal(before.some(c => c.providerId === 'magpie-router'), false);

  // 2. 同步 Magpie（无需 API Key）
  await api('/magpie/sync', 'POST', {
    models: ['qwen-local', 'group/balanced'],
    isDefault: true,
    baseUrl: mock.baseUrl,
  });
  const after = await api('/agent-model-connections');
  const magpieConn = after.find(c => c.providerId === 'magpie-router' && c.supportedHarnesses.includes('omp'));
  assert.ok(magpieConn, '同步后应自动生成支持 OMP 的 magpie-router 共享连接');
  assert.equal(magpieConn.protocol, 'openai-chat-completions');
  assert.ok(magpieConn.supportedHarnesses.includes('omp'), 'supportedHarnesses 必须包含 omp');
  assert.deepEqual(magpieConn.models, ['qwen-local', 'group/balanced']);
});

const realOmpPath = resolveHarnessExecutable('omp', { command: 'omp', args: [...OMP_ACP_ARGS] });
const realSkip = realOmpPath ? false : '当前环境未安装真实 omp CLI，跳过真实冒烟';

test('真实 OMP CLI + 本地模拟 Magpie 上游：受限握手、路由组直连、重启续接、Bot/编排只读角色与失败不回退', { skip: realSkip, timeout: 180_000 }, async t => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-omp-magpie-real-')));
  const home = join(dir, 'home');
  const work = join(dir, 'work');
  mkdirSync(work, { recursive: true });
  const mock = await startMockMagpieServer();
  const host = createKeychain();
  const ompNativeSettings = join(homedir(), '.omp', 'agent', 'settings.json');
  const ompNativeModels = join(homedir(), '.omp', 'agent', 'models.json');
  const beforeSettingsHash = sha256IfExists(ompNativeSettings);
  const beforeModelsHash = sha256IfExists(ompNativeModels);

  let runtime;
  const boot = async () => {
    if (runtime) await runtime.close();
    runtime = await startRuntime({ host, home });
  };
  await boot();
  t.after(async () => {
    await runtime?.close();
    await mock.close();
    rmSync(dir, { recursive: true, force: true });
    // 验证未改动原生 OMP 配置
    assert.equal(sha256IfExists(ompNativeSettings), beforeSettingsHash, '不得修改原生 ~/.omp/agent/settings.json');
    assert.equal(sha256IfExists(ompNativeModels), beforeModelsHash, '不得修改原生 ~/.omp/agent/models.json');
  });

  const api = async (path, method = 'GET', body) => {
    const res = await fetch(runtime.config.baseUrl + path, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(90_000),
      headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
    });
    return { status: res.status, json: await res.json() };
  };
  const apiOk = async (path, method = 'GET', body, label = path) => {
    const res = await api(path, method, body);
    assert.equal(res.status, 200, `${label} HTTP 状态异常（${res.status}）：${JSON.stringify(res.json)}`);
    assert.equal(res.json?.code, 0, `${label} 业务错误（code=${res.json?.code}）：${res.json?.message}`);
    assert.ok(res.json?.data !== null && res.json?.data !== undefined, `${label} 返回空 data：${JSON.stringify(res.json)}`);
    return res.json.data;
  };

  // 1. 同步本地模拟 Magpie 上游（无 API Key）
  await apiOk('/magpie/sync', 'POST', {
    models: ['qwen-local', 'group/balanced'],
    isDefault: true,
    baseUrl: mock.baseUrl,
  }, '同步 Magpie');
  const conns = await apiOk('/agent-model-connections', 'GET', undefined, '读取共享连接');
  const magpieConn = conns.find(c => c.providerId === 'magpie-router' && c.supportedHarnesses.includes('omp'));
  assert.ok(magpieConn);

  // 2. 真实 OMP 受限 ACP 探测通过，且不支持写入型 Worker
  const probed = await apiOk('/harnesses/omp/probe', 'POST', {}, '探测 OMP');
  assert.equal(probed.available, true, probed.reason);
  assert.equal(probed.capabilities.supportsWriteWorker, false);

  // 3. 普通对话原子切换 OMP + Magpie 普通模型与路由组
  const ws = await apiOk('/workspaces', 'POST', { name: 'OMP Magpie 验收', kind: 'coding', rootPath: work }, '创建工作区');
  const created = await apiOk('/sessions', 'POST', { workspaceId: ws.id, scene: 'coding', title: 'OMP Magpie' }, '创建会话');
  const sp = `/sessions/${created.id}`;

  const switchOkData = await apiOk(`${sp}/harness`, 'POST', {
    harnessId: 'omp',
    modelSource: 'creaone',
    providerId: magpieConn.id,
    modelId: 'group/balanced',
  }, '切换 OMP + Magpie');
  assert.equal(switchOkData.session.activeHarness, 'omp');
  assert.equal(switchOkData.session.activeProvider, magpieConn.id);
  assert.equal(switchOkData.session.activeModelSource, 'creaone');
  assert.equal(switchOkData.session.activeModel, 'group/balanced');

  // 无效连接切换必须失败且保留旧配置
  const switchBad = await api(`${sp}/harness`, 'POST', {
    harnessId: 'omp',
    modelSource: 'creaone',
    providerId: magpieConn.id,
    modelId: 'nonexistent-model',
  });
  assert.notEqual(switchBad.json.code, 0, '非法模型切换必须报错');
  const sessionAfterBad = await apiOk(sp, 'GET', undefined, '读取非法切换后会话');
  assert.equal(sessionAfterBad.activeModel, 'group/balanced', '切换失败必须保留旧模型');

  // 发送消息：先断言 HTTP 与业务响应成功且存在 turnId，避免 null.turnId 掩盖真正错误
  mock.requests.length = 0;
  const turn1 = await apiOk(`${sp}/messages`, 'POST', { content: 'Say hi' }, '发送首轮消息');
  assert.ok(typeof turn1.turnId === 'string' && turn1.turnId.length > 0, `首轮发送未返回有效 turnId：${JSON.stringify(turn1)}`);
  const done1 = await until(async () => {
    const events = (await apiOk(`${sp}/events`, 'GET', undefined, '读取首轮事件')).filter(e => e.payload.turnId === turn1.turnId);
    return events.find(e => e.type === 'turn_completed' || e.type === 'turn_error');
  }, 'OMP Magpie 路由组首轮未结束');
  assert.equal(done1.type, 'turn_completed', JSON.stringify(done1.payload));
  const completionReqs1 = mock.requests.filter(r => r.url?.startsWith('/v1/chat/completions'));
  assert.ok(completionReqs1.length >= 1, `请求应发送到本地模拟 Magpie，实际收到 ${mock.requests.length} 条`);
  assert.equal(completionReqs1[0].body?.model, 'group/balanced');

  // 4. 重启运行时，核对会话路由字段与续接
  await boot();
  const restored = await apiOk(sp, 'GET', undefined, '重启后读取会话');
  assert.equal(restored.activeHarness, 'omp');
  assert.equal(restored.activeProvider, magpieConn.id);
  assert.equal(restored.activeModelSource, 'creaone');
  assert.equal(restored.activeModel, 'group/balanced');

  // 5. 失败不回退：模拟上游返回不可重试的 HTTP 401，先断言发送接口成功再核验不回退到原生模型
  mock.requests.length = 0;
  mock.setFailAll({ status: 401, message: 'simulated magpie auth failure' });
  const turnFail = await apiOk(`${sp}/messages`, 'POST', { content: 'Should fail' }, '发送 401 失败轮消息');
  assert.ok(typeof turnFail.turnId === 'string' && turnFail.turnId.length > 0, `401 轮发送未返回有效 turnId：${JSON.stringify(turnFail)}`);
  const doneFail = await until(async () => {
    const events = (await apiOk(`${sp}/events`, 'GET', undefined, '读取 401 轮事件')).filter(e => e.payload.turnId === turnFail.turnId);
    return events.find(e => e.type === 'turn_completed' || e.type === 'turn_error');
  }, '模拟上游 401 未返回终止事件');
  const failEvents = (await apiOk(`${sp}/events`, 'GET', undefined, '读取 401 轮完整事件')).filter(e => e.payload.turnId === turnFail.turnId);
  const failMsgs = failEvents.filter(e => e.type === 'assistant_message').map(e => e.payload.content).join('');
  assert.ok(mock.requests.some(r => r.url?.startsWith('/v1/chat/completions')), '失败请求仍须打到 Magpie 上游而非 MiMo/Claude Code');
  assert.ok(!failMsgs.includes('MOCK_MAGPIE_OK'), '上游失败时不得伪装返回成功内容');
  if (doneFail.type !== 'turn_error') {
    // 实测 omp/19.3.0 ACP 会把上游 HTTP 401 错误作为文本块返回并结束回合，这里确认透出的是 Magpie 真实错误而非回退原生模型。
    assert.match(failMsgs, /401|simulated magpie auth failure/iu, `未回退且应透出 Magpie 真实错误：${failMsgs}`);
  }
  mock.setFailAll(null);

  // 6. 确认个人助手（Bot）使用 OMP + Magpie 模型可正常切换并发起真实对话（走本地模拟上游）
  const assistantProfileRes = await api('/assistant/profile');
  if (assistantProfileRes.json.code === 0) {
    const setEngineRes = await api('/assistant/profile', 'PATCH', {
      authorizedWorkspaceIds: [ws.id],
      defaultEngine: {
        harnessId: 'omp',
        modelSource: 'creaone',
        providerId: magpieConn.id,
        modelId: 'qwen-local',
      },
    });
    assert.equal(setEngineRes.json.code, 0, setEngineRes.json.message);
    const topicRes = await api('/assistant/topics', 'POST', { title: 'OMP Magpie Bot', workspaceId: ws.id });
    assert.equal(topicRes.json.code, 0, topicRes.json.message);
    const topicId = topicRes.json.data.sessionId ?? topicRes.json.data.id;
    mock.requests.length = 0;
    const botTurn = await apiOk(`/sessions/${topicId}/messages`, 'POST', { content: 'Bot ping' }, '发送个人助手消息');
    assert.ok(typeof botTurn.turnId === 'string' && botTurn.turnId.length > 0, `Bot 发送未返回有效 turnId：${JSON.stringify(botTurn)}`);
    const botDone = await until(async () => {
      const events = (await apiOk(`/sessions/${topicId}/events`, 'GET', undefined, '读取个人助手事件'))
        .filter(e => e.payload.turnId === botTurn.turnId);
      return events.find(e => e.type === 'turn_completed' || e.type === 'turn_error');
    }, '个人助手 OMP + Magpie 轮次未结束');
    assert.equal(botDone.type, 'turn_completed', JSON.stringify(botDone.payload));
    const botReqs = mock.requests.filter(r => r.url?.startsWith('/v1/chat/completions'));
    assert.ok(botReqs.length >= 1, '个人助手请求必须发到本地模拟 Magpie');
    assert.equal(botReqs[0].body?.model, 'qwen-local');
  }

  // 7. 确认编排中 OMP 只读角色可用（写入型 Worker 仍由 supportsWriteWorker=false 阻止）
  const profile = (await api('/orchestration/profile')).json.data;
  const checkReadOnly = await api('/orchestration/profile', 'PATCH', {
    roles: {
      ...profile.roles,
      reviewer: {
        ...profile.roles.reviewer,
        harnessId: 'omp',
        modelSource: 'creaone',
        sharedConnectionId: magpieConn.id,
        modelId: 'qwen-local',
      },
    },
  });
  assert.equal(checkReadOnly.json.code, 0, checkReadOnly.json.message);
  // 校验写入型 Worker 能力边界未被扩大
  const ompInfo = (await api('/harnesses')).json.data.find(h => h.id === 'omp');
  assert.equal(ompInfo?.capabilities?.supportsWriteWorker, false, 'OMP 不得扩大为写入型 Worker');
  // 预检编排：当把写入型角色（backend）改为 OMP 时，预检应明确提示不支持写入型 Worker
  const preflightRes = await api('/orchestration/preflight', 'POST', {
    prompt: '只读核验',
    workspaceId: ws.id,
    roles: {
      ...checkReadOnly.json.data.roles,
      backend: {
        ...checkReadOnly.json.data.roles.backend,
        harnessId: 'omp',
        modelSource: 'creaone',
        sharedConnectionId: magpieConn.id,
        modelId: 'qwen-local',
      },
    },
  });
  if (preflightRes.json.code === 0 && Array.isArray(preflightRes.json.data?.issues)) {
    const blocked = preflightRes.json.data.issues.some(i =>
      JSON.stringify(i).includes('omp') || JSON.stringify(i).includes('写入'));
    assert.ok(blocked || preflightRes.json.data.ready === false, '编排预检不得允许 OMP 作为写入型角色就绪');
  }

  // 验证真实 OMP 版本可被解析（附在测试日志）
  const ver = execFileSync(realOmpPath, ['--version'], { encoding: 'utf8' }).trim();
  assert.match(ver, /omp\/\d+/u);
});
