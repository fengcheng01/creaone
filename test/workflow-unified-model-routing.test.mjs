import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { buildClaudeSharedModelEnvironment } from '../src/runtime/harnesses/claude-code-adapter.ts';
import { startLocalModelRelay } from '../src/runtime/local-model-relay.ts';
import { OrchestratorEngine } from '../src/runtime/orchestrator.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { SharedModelRouter } from '../src/runtime/shared-model-router.ts';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { classifyProviderError, classifyWorkflowFailure, providerFailure } from '../src/shared/errors.ts';
import { Store } from '../src/storage/db.ts';

/** 创建一个记录所有实际请求路径、请求头与请求体的本地模拟 HTTP 网关。 */
async function startMockGateway({
  name,
  allowedModels,
  expectedApiKey,
  replyPrefix,
  forceStatus,
}) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let body = {};
    try {
      body = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      body = { rawBody };
    }
    requests.push({
      gateway: name,
      url: req.url,
      method: req.method,
      headers: req.headers,
      model: body.model,
      body,
    });
    if (forceStatus) {
      res.writeHead(forceStatus, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid API key provided' } }));
      return;
    }
    const authHeader = String(req.headers.authorization || req.headers['x-api-key'] || '');
    const token = authHeader.replace(/^Bearer\s+/iu, '').trim();
    if (expectedApiKey && token !== expectedApiKey) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'authentication_error', message: `Invalid API key for ${name}` } }));
      return;
    }
    if (Array.isArray(allowedModels) && !allowedModels.includes(body.model)) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        error: {
          type: 'invalid_request_error',
          message: `The supported API model names are ${allowedModels.join(', ')}, but you passed ${body.model}.`,
        },
      }));
      return;
    }
    const text = `${replyPrefix}:${body.model}`;
    if (req.url?.includes('/chat/completions')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({
        id: `chatcmpl-${requests.length}`,
        object: 'chat.completion.chunk',
        model: body.model,
        choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
      })}\n\n`);
      res.write(`data: ${JSON.stringify({
        id: `chatcmpl-${requests.length}`,
        object: 'chat.completion.chunk',
        model: body.model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`event: message_start\ndata: ${JSON.stringify({
      type: 'message_start',
      message: { id: `msg-${requests.length}`, type: 'message', role: 'assistant', model: body.model, content: [], usage: { input_tokens: 1, output_tokens: 1 } },
    })}\n\n`);
    res.write(`event: content_block_start\ndata: ${JSON.stringify({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    })}\n\n`);
    res.write(`event: content_block_delta\ndata: ${JSON.stringify({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text },
    })}\n\n`);
    res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
    res.write(`event: message_delta\ndata: ${JSON.stringify({
      type: 'message_delta',
      delta: { stop_reason: 'end_turn' },
      usage: { output_tokens: 1 },
    })}\n\n`);
    res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    close: () => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections?.();
    }),
  };
}

function createMockClaudeAdapter(nativeGateway, traceLog) {
  return {
    id: 'claude-code',
    name: 'Claude Code',
    kind: 'builtin',
    capabilities: {
      canBeMaster: true, canInjectMcp: true, supportsResume: true, supportsApprovals: true,
      supportsStreaming: true, supportsOfficeAndBrowser: true, supportsSteering: false, enforcedReadOnly: true,
    },
    async probe() {
      return {
        id: 'claude-code', name: 'Claude Code', available: true, authenticated: true, nativeAuthenticated: true,
        defaultModel: 'deepseek-flash',
        models: [
          { id: 'deepseek-flash', label: 'DeepSeek Flash', isDefault: true },
          { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
        ],
      };
    },
    async run(request, callbacks) {
      const route = request.modelRoute;
      const effectiveModel = route?.modelId ?? request.modelId ?? 'deepseek-flash';
      const targetUrl = route ? `${route.baseUrl}/v1/messages` : `${nativeGateway.url}/messages`;
      const authToken = route ? route.token : 'sk-native-deepseek';
      traceLog.push({
        role: request.worker?.role ?? 'chat',
        hasModelRoute: Boolean(route),
        effectiveModel,
        targetUrl,
        tokenIsNative: authToken === 'sk-native-deepseek',
        promptHead: request.input.content.slice(0, 80),
      });
      if (route) {
        assert.notEqual(route.token, 'sk-mimo-secret', 'relay token 不得等于真实 API Key');
        assert.notEqual(route.token, 'sk-vendor-b-secret', 'relay token 不得等于真实 API Key');
      }
      const res = await fetch(targetUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': authToken,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: effectiveModel,
          max_tokens: 128,
          stream: true,
          messages: [{ role: 'user', content: request.input.content }],
        }),
      });
      const text = await res.text();
      if (!res.ok) {
        throw providerFailure(
          { status: res.status, message: text, responseBody: text },
          'Claude Code 未成功完成请求，请检查登录态或会话配置',
        );
      }
      callbacks.bind(request.externalSessionId || `mock-cc-${traceLog.length}`);
      callbacks.delivered?.();
      const summary = request.worker?.role === 'planner'
        ? '# 规格书\n\n完成三阶段路由验证。\n\n# 任务拆解\n- 实现统一实现任务'
        : request.worker?.role === 'reviewer'
          ? '审测结果\n```json\n' + JSON.stringify({
            passed: true,
            summary: '审测通过',
            issues: [],
            roleReviews: [{ role: 'frontend', decision: 'no_change_required', reason: '纯路由契约验收无需改动工作区文件' }],
          }) + '\n```'
          : `完成:${effectiveModel}`;
      callbacks.emit('text_delta', { delta: summary });
    },
  };
}

test('错误分类准确区分 HTTP 400 模型不匹配、401 鉴权失败、连接删除与协议不兼容', () => {
  const mismatch = 'The supported API model names are deepseek-flash, deepseek-v4-pro, but you passed mimo-v2.6-flash.';
  assert.equal(classifyProviderError({ status: 400, responseBody: mismatch }), 'model_mismatch');
  assert.equal(classifyWorkflowFailure({ status: 400, responseBody: mismatch }), 'model_mismatch');
  const err = providerFailure({ status: 400, responseBody: mismatch }, 'Claude Code 未成功完成请求，请检查登录态或会话配置');
  assert.doesNotMatch(err.message, /请检查登录态或会话配置/u);
  assert.match(err.message, /HTTP 400|不匹配/u);

  assert.equal(classifyWorkflowFailure(new Error('HTTP 401 Invalid API key')), 'auth');
  assert.equal(classifyWorkflowFailure(new Error('所选 CreaOne 模型连接不存在')), 'connection_missing');
  assert.equal(classifyWorkflowFailure(new Error('该模型连接不支持 codex，请选择 openai-responses 协议连接')), 'protocol_incompatible');
  assert.equal(classifyWorkflowFailure(new Error('模型连接的地址、协议或鉴权方式已变更')), 'route_changed');
});

test('Windows 大小写不敏感剥离 Claude Code 环境变量且不污染 base 对象', () => {
  const base = {
    PATH: '/usr/bin',
    anthropic_api_key: 'sk-old-lower',
    ANTHROPIC_AUTH_TOKEN: 'sk-old-token',
    Anthropic_Base_Url: 'https://deepseek.example.com',
    ANTHROPIC_MODEL: 'deepseek-flash',
    ANTHROPIC_SMALL_FAST_MODEL: 'deepseek-flash',
    ANTHROPIC_CUSTOM_HEADERS: 'x-custom: 1',
    CLAUDE_CODE_USE_BEDROCK: '1',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
  };
  const env = buildClaudeSharedModelEnvironment(
    {
      baseUrl: 'http://127.0.0.1:43210/relay',
      token: 'ephemeral-relay-token',
      protocol: 'anthropic-messages',
      modelId: 'mimo-v2.6-flash',
      identity: 'id-1',
      expiresAt: Date.now() + 60_000,
      contextWindow: 128_000,
    },
    base,
  );
  assert.equal(base.anthropic_api_key, 'sk-old-lower');
  assert.equal(base.Anthropic_Base_Url, 'https://deepseek.example.com');
  assert.equal(env.anthropic_api_key, undefined);
  assert.equal(env.Anthropic_Base_Url, undefined);
  assert.equal(env.ANTHROPIC_MODEL, undefined);
  assert.equal(env.ANTHROPIC_SMALL_FAST_MODEL, undefined);
  assert.equal(env.ANTHROPIC_CUSTOM_HEADERS, undefined);
  assert.equal(env.CLAUDE_CODE_USE_BEDROCK, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:43210/relay');
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'ephemeral-relay-token');
  assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
});

test('普通对话 + 固定编排三阶段 + 重跑跨来源切换 + 脱敏 + 预检 + 连接变更拦截', { timeout: 60000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-wf-routing-'));
  const deepseek = await startMockGateway({
    name: 'native-deepseek',
    allowedModels: ['deepseek-flash', 'deepseek-v4-pro'],
    expectedApiKey: 'sk-native-deepseek',
    replyPrefix: 'DS',
  });
  const mimo = await startMockGateway({
    name: 'creaone-mimo',
    allowedModels: ['mimo-v2.6-flash', 'shared-same-model'],
    expectedApiKey: 'sk-mimo-secret',
    replyPrefix: 'MIMO',
  });
  const vendorB = await startMockGateway({
    name: 'creaone-vendor-b',
    allowedModels: ['shared-same-model'],
    expectedApiKey: 'sk-vendor-b-secret',
    replyPrefix: 'VENDOR_B',
  });
  const authFail = await startMockGateway({
    name: 'auth-fail',
    forceStatus: 401,
    replyPrefix: 'FAIL',
  });
  const traceLog = [];
  const claudeAdapter = createMockClaudeAdapter(deepseek, traceLog);
  const runtime = await startRuntime({
    host: createKeychain(),
    home,
    externalHarnesses: [claudeAdapter],
  });
  let runtimeClosed = false;
  let runtime2;
  let relay2;
  let repoDir;
  t.after(async () => {
    await runtime2?.close();
    await relay2?.close();
    if (!runtimeClosed) {
      runtimeClosed = true;
      await runtime.close();
    }
    await Promise.allSettled([deepseek.close(), mimo.close(), vendorB.close(), authFail.close()]);
    if (repoDir) rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const api = async (path, method = 'GET', body) => {
    const res = await fetch(runtime.config.baseUrl + path, {
      method,
      headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await res.json();
    return { status: res.status, ...json };
  };
  const ok = async (path, method = 'GET', body) => {
    const res = await api(path, method, body);
    assert.equal(res.code, 0, `${method} ${path} failed: ${res.message}`);
    return res.data;
  };

  await ok('/harnesses/claude-code/config', 'PATCH', { executablePath: process.execPath });
  const mimoProvider = await ok('/models', 'POST', {
    name: 'MiMo', apiType: 'openai-compatible', baseUrl: mimo.url, apiKey: 'sk-mimo-secret',
    models: ['mimo-v2.6-flash', 'shared-same-model'],
  });
  const vendorBProvider = await ok('/models', 'POST', {
    name: 'Vendor B', apiType: 'openai-compatible', baseUrl: vendorB.url, apiKey: 'sk-vendor-b-secret',
    models: ['shared-same-model'],
  });
  const connections = await ok('/agent-model-connections');
  const mimoConn = connections.find(c => c.providerId === mimoProvider.id && c.protocol === 'anthropic-messages');
  const vendorBConn = connections.find(c => c.providerId === vendorBProvider.id && c.protocol === 'anthropic-messages');
  assert.ok(mimoConn && vendorBConn);
  assert.notEqual(mimoConn.id, vendorBConn.id);

  // 1. 普通对话选择 Claude Code + CreaOne MiMo 正常路由且不退化
  const session = await ok('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
  const chatTurn = await ok(`/sessions/${session.id}/messages`, 'POST', {
    harnessId: 'claude-code',
    providerId: mimoConn.id,
    modelSource: 'creaone',
    modelId: 'mimo-v2.6-flash',
    content: '普通对话测试',
  });
  for (let i = 0; i < 100; i++) {
    const events = await ok(`/sessions/${session.id}/events`);
    const end = events.find(e => e.payload.turnId === chatTurn.turnId && ['turn_completed', 'turn_error'].includes(e.type));
    if (end) {
      assert.equal(end.type, 'turn_completed', JSON.stringify(end.payload));
      break;
    }
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(mimo.requests.length, 1);
  assert.equal(mimo.requests[0].model, 'mimo-v2.6-flash');
  assert.equal(mimo.requests[0].headers.authorization, 'Bearer sk-mimo-secret');
  assert.equal(deepseek.requests.length, 0);

  // 2. 预检：原生模型标记 native_unverified，共享 MiMo 标记 ready，不存在模型或连接被拦截
  const preflight = await ok('/orchestration/preflight', 'POST', {
    mode: 'full',
    roleOverrides: {
      planner: { harnessId: 'claude-code', modelSource: 'native', modelId: 'deepseek-flash' },
      frontend: { harnessId: 'claude-code', modelSource: 'creaone', sharedConnectionId: mimoConn.id, modelId: 'mimo-v2.6-flash' },
      backend: { harnessId: 'claude-code', modelSource: 'native', modelId: 'deepseek-v4-pro' },
      reviewer: { harnessId: 'claude-code', modelSource: 'native', modelId: 'deepseek-flash' },
    },
  });
  assert.equal(preflight.ok, true);
  assert.equal(preflight.resolvedRoles.planner.verificationState, 'native_unverified');
  assert.equal(preflight.resolvedRoles.frontend.verificationState, 'ready');
  assert.equal(preflight.resolvedRoles.frontend.providerName, 'MiMo');

  const preflightBad = await ok('/orchestration/preflight', 'POST', {
    mode: 'full',
    roleOverrides: {
      planner: { harnessId: 'claude-code', modelSource: 'native', modelId: 'deepseek-flash' },
      frontend: { harnessId: 'claude-code', modelSource: 'creaone', sharedConnectionId: 'deleted-conn', modelId: 'mimo-v2.6-flash' },
      backend: { harnessId: 'claude-code', modelSource: 'native', modelId: 'deepseek-v4-pro' },
      reviewer: { harnessId: 'claude-code', modelSource: 'native', modelId: 'deepseek-flash' },
    },
  });
  assert.equal(preflightBad.ok, false);
  const feMissing = preflightBad.missing.find(m => m.role === 'frontend');
  assert.ok(feMissing);
  assert.match(feMissing.reason, /不存在/u);

  // 3. 保存与重新加载编排配置保持完整身份
  await ok('/orchestration/profile', 'PATCH', {
    requirePlanApproval: false,
    roles: {
      planner: { harnessId: 'claude-code', modelSource: 'native', modelId: 'deepseek-flash' },
      frontend: { harnessId: 'claude-code', modelSource: 'creaone', sharedConnectionId: mimoConn.id, modelId: 'mimo-v2.6-flash' },
      backend: { harnessId: 'claude-code', modelSource: 'native', modelId: 'deepseek-v4-pro' },
      reviewer: { harnessId: 'claude-code', modelSource: 'native', modelId: 'deepseek-flash' },
    },
  });
  const reloadedProfile = await ok('/orchestration/profile');
  assert.equal(reloadedProfile.roles.frontend.modelSource, 'creaone');
  assert.equal(reloadedProfile.roles.frontend.sharedConnectionId, mimoConn.id);
  assert.equal(reloadedProfile.roles.frontend.modelId, 'mimo-v2.6-flash');

  // 4. 三阶段编排：原生 DeepSeek -> 共享 MiMo -> 原生 DeepSeek（使用独立临时代码工作区以便审测稳定性核验通过）
  repoDir = mkdtempSync(join(tmpdir(), 'creaone-wf-repo-'));
  writeFileSync(join(repoDir, 'README.md'), '# test repo\n');
  const codingWs = await ok('/workspaces', 'POST', { name: '路由验收工作区', rootPath: repoDir, kind: 'coding' });
  deepseek.requests.length = 0;
  mimo.requests.length = 0;
  const wfSession = await ok('/sessions', 'POST', { workspaceId: codingWs.id });
  const run = await ok(`/sessions/${wfSession.id}/workflows`, 'POST', {
    prompt: '验证三阶段路由',
    mode: 'frontend_only',
  });
  let finalRun = run;
  for (let i = 0; i < 200; i++) {
    const list = await ok(`/sessions/${wfSession.id}/workflows`);
    finalRun = list.find(item => item.id === run.id);
    if (['completed', 'halted', 'failed', 'cancelled'].includes(finalRun.status)) break;
    await new Promise(r => setTimeout(r, 30));
  }
  assert.equal(finalRun.status, 'completed', JSON.stringify({ err: finalRun.errorMessage, halt: finalRun.haltReason }));
  assert.equal(deepseek.requests.length, 2);
  assert.equal(deepseek.requests[0].model, 'deepseek-flash');
  assert.equal(deepseek.requests[1].model, 'deepseek-flash');
  assert.equal(mimo.requests.length, 1);
  assert.equal(mimo.requests[0].model, 'mimo-v2.6-flash');
  // 脱敏校验：阶段记录中绝不含真实 API Key
  const serializedRun = JSON.stringify(finalRun);
  assert.equal(serializedRun.includes('sk-mimo-secret'), false);
  assert.equal(serializedRun.includes('sk-native-deepseek'), false);
  const feStage = finalRun.stages.find(s => s.role === 'frontend');
  assert.equal(feStage.modelSource, 'creaone');
  assert.equal(feStage.providerName, 'MiMo');

  // 5. 失败阶段重跑：先故意用 native + mimo-v2.6-flash 触发 DeepSeek HTTP 400，确认精准分类，再切回 CreaOne MiMo 成功，再切回 DeepSeek 成功
  const badRetry = await ok(`/workflows/${finalRun.id}/stages/planner/retry`, 'POST', {
    harnessId: 'claude-code',
    modelSource: 'native',
    sharedConnectionId: '',
    modelId: 'mimo-v2.6-flash',
  });
  assert.ok(badRetry.retryError);
  assert.match(badRetry.retryError, /HTTP 400|不匹配/u);
  assert.doesNotMatch(badRetry.retryError, /请检查登录态或会话配置/u);
  const failedPlanner = [...badRetry.run.stages].reverse().find(s => s.role === 'planner');
  assert.equal(failedPlanner.failureCategory, 'model_mismatch');

  const prevMimoCount = mimo.requests.length;
  const prevDsCount = deepseek.requests.length;
  const prevFeStages = badRetry.run.stages.filter(s => s.role === 'frontend').length;
  const retryToMimo = await ok(`/workflows/${finalRun.id}/stages/planner/retry`, 'POST', {
    harnessId: 'claude-code',
    modelSource: 'creaone',
    sharedConnectionId: mimoConn.id,
    modelId: 'mimo-v2.6-flash',
  });
  assert.equal(retryToMimo.retryError, null);
  assert.equal(mimo.requests.length, prevMimoCount + 1);
  assert.equal(mimo.requests.at(-1).model, 'mimo-v2.6-flash');
  assert.equal(retryToMimo.run.stages.filter(s => s.role === 'frontend').length, prevFeStages, '已完成阶段不得重复执行');

  const retryBackToDs = await ok(`/workflows/${finalRun.id}/stages/planner/retry`, 'POST', {
    harnessId: 'claude-code',
    modelSource: 'native',
    sharedConnectionId: '',
    modelId: 'deepseek-flash',
  });
  assert.equal(retryBackToDs.retryError, null);
  assert.equal(deepseek.requests.length, prevDsCount + 1);
  assert.equal(deepseek.requests.at(-1).model, 'deepseek-flash');

  // 6. 自由 DAG：并行节点使用同名模型不同厂商（Vendor A vs Vendor B），严格隔离
  mimo.requests.length = 0;
  vendorB.requests.length = 0;
  const dagTpl = await ok('/orchestration/dags', 'POST', {
    name: '并行同名模型隔离测试',
    nodes: [
      { id: 'a', kind: 'agent', title: 'MiMo节点', prompt: '分析 A', harnessId: 'claude-code', modelSource: 'creaone', sharedConnectionId: mimoConn.id, modelId: 'shared-same-model', access: 'read_only', outputMode: 'text', x: 0, y: 0 },
      { id: 'b', kind: 'agent', title: 'VendorB节点', prompt: '分析 B', harnessId: 'claude-code', modelSource: 'creaone', sharedConnectionId: vendorBConn.id, modelId: 'shared-same-model', access: 'read_only', outputMode: 'text', x: 0, y: 180 },
    ],
    edges: [],
    reworkRules: [],
  });
  const dagSession = await ok('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
  const dagRun = await ok(`/sessions/${dagSession.id}/dags`, 'POST', {
    graphId: dagTpl.graphId, revision: dagTpl.revision, prompt: '并行测试',
  });
  let dagFinal = dagRun;
  for (let i = 0; i < 200; i++) {
    dagFinal = await ok(`/dag-runs/${dagRun.id}`);
    if (['completed', 'blocked', 'failed', 'cancelled'].includes(dagFinal.status)) break;
    await new Promise(r => setTimeout(r, 30));
  }
  assert.equal(dagFinal.status, 'completed', dagFinal.error);
  assert.equal(mimo.requests.length, 1);
  assert.equal(mimo.requests[0].headers.authorization, 'Bearer sk-mimo-secret');
  assert.equal(vendorB.requests.length, 1);
  assert.equal(vendorB.requests[0].headers.authorization, 'Bearer sk-vendor-b-secret');

  // 6b. 自由 DAG 节点重试：显式跨来源切换（原生 DeepSeek -> 共享 MiMo），不重跑已完成兄弟节点
  const dagSwapTpl = await ok('/orchestration/dags', 'POST', {
    name: 'DAG跨来源切换重试测试',
    nodes: [
      { id: 'n1', kind: 'agent', title: '已完成兄弟', prompt: '兄弟任务', harnessId: 'claude-code', modelSource: 'native', modelId: 'deepseek-flash', access: 'read_only', outputMode: 'text', x: 0, y: 0 },
      { id: 'n2', kind: 'agent', title: '失败目标', prompt: '目标任务', harnessId: 'claude-code', modelSource: 'native', modelId: 'mimo-v2.6-flash', access: 'read_only', outputMode: 'text', x: 0, y: 180 },
    ],
    edges: [],
    reworkRules: [],
  });
  const dagSwapSession = await ok('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
  const dagSwapRun = await ok(`/sessions/${dagSwapSession.id}/dags`, 'POST', {
    graphId: dagSwapTpl.graphId, revision: dagSwapTpl.revision, prompt: 'DAG 重试切换测试',
  });
  let dagSwapBlocked = dagSwapRun;
  for (let i = 0; i < 200; i++) {
    dagSwapBlocked = await ok(`/dag-runs/${dagSwapRun.id}`);
    if (dagSwapBlocked.status === 'blocked' && dagSwapBlocked.state.nodes.n1.status === 'completed') break;
    await new Promise(r => setTimeout(r, 30));
  }
  assert.equal(dagSwapBlocked.status, 'blocked');
  assert.equal(dagSwapBlocked.state.nodes.n1.status, 'completed');
  assert.equal(dagSwapBlocked.state.nodes.n2.status, 'failed');
  assert.equal(dagSwapBlocked.state.nodes.n2.attempts.at(-1).failureCategory, 'model_mismatch');
  const n1AttemptsBefore = dagSwapBlocked.state.nodes.n1.attempts.length;
  mimo.requests.length = 0;
  await ok(`/dag-runs/${dagSwapRun.id}/retry`, 'POST', {
    nodeId: 'n2',
    expectedRevision: dagSwapBlocked.revision,
    harnessId: 'claude-code',
    modelSource: 'creaone',
    sharedConnectionId: mimoConn.id,
    modelId: 'mimo-v2.6-flash',
  });
  let dagSwapDone = dagSwapBlocked;
  for (let i = 0; i < 200; i++) {
    dagSwapDone = await ok(`/dag-runs/${dagSwapRun.id}`);
    if (['completed', 'blocked', 'failed', 'cancelled'].includes(dagSwapDone.status)) break;
    await new Promise(r => setTimeout(r, 30));
  }
  assert.equal(dagSwapDone.status, 'completed', dagSwapDone.error);
  assert.equal(dagSwapDone.state.nodes.n1.attempts.length, n1AttemptsBefore, '已完成兄弟节点不得重复执行');
  assert.equal(mimo.requests.length, 1);
  assert.equal(mimo.requests[0].model, 'mimo-v2.6-flash');

  // 7. 连接地址变更后重跑被阻止（提示路由变更），显式切换新连接后成功
  await ok('/models', 'POST', {
    id: mimoProvider.id,
    name: 'MiMo',
    apiType: 'openai-compatible',
    baseUrl: authFail.url,
    apiKey: 'sk-mimo-secret',
    models: ['mimo-v2.6-flash', 'shared-same-model'],
  });
  const changedRetry = await api(`/workflows/${finalRun.id}/stages/frontend/retry`, 'POST', {});
  assert.equal(changedRetry.data.run.haltReason, 'model_route_changed');
  assert.match(changedRetry.data.retryError, /变更|重新/u);

  // 8. 连接地址变更后，显式切换为原生 DeepSeek 可直接重跑成功
  const recoveredRetry = await ok(`/workflows/${finalRun.id}/stages/frontend/retry`, 'POST', {
    harnessId: 'claude-code',
    modelSource: 'native',
    sharedConnectionId: '',
    modelId: 'deepseek-flash',
  });
  assert.equal(recoveredRetry.retryError, null);

  // 8b. 旧模板兼容（P1-1 正向复现）：仅有 modelId（MiMo 模型）且来源为 inherit、引擎无默认共享连接时，必须阻断启动而非误打原生
  const legacyPreflight = await ok('/orchestration/preflight', 'POST', {
    mode: 'full',
    roleOverrides: {
      planner: { harnessId: 'claude-code', modelSource: 'native', modelId: 'deepseek-flash' },
      frontend: { harnessId: 'claude-code', modelSource: 'inherit', modelId: 'mimo-v2.6-flash' },
      backend: { harnessId: 'claude-code', modelSource: 'native', modelId: 'deepseek-v4-pro' },
      reviewer: { harnessId: 'claude-code', modelSource: 'native', modelId: 'deepseek-flash' },
    },
  });
  assert.equal(legacyPreflight.ok, false);
  assert.equal(legacyPreflight.resolvedRoles.frontend.verificationState, 'blocked');
  assert.match(legacyPreflight.resolvedRoles.frontend.reason ?? '', /歧义|未明确来源|重新选择/u);
  const legacyStart = await api(`/sessions/${wfSession.id}/workflows`, 'POST', {
    prompt: '应被歧义阻断',
    mode: 'frontend_only',
    roleOverrides: {
      planner: { harnessId: 'claude-code', modelSource: 'native', modelId: 'deepseek-flash' },
      frontend: { harnessId: 'claude-code', modelSource: 'inherit', modelId: 'mimo-v2.6-flash' },
      reviewer: { harnessId: 'claude-code', modelSource: 'native', modelId: 'deepseek-flash' },
    },
  });
  assert.notEqual(legacyStart.code, 0);
  assert.match(legacyStart.message, /未明确来源|重新选择/u);

  // 8c. P1-1 自由 DAG 正向复现：inherit + mimo-v2.6-flash 预检阻断
  const legacyDagTpl = await ok('/orchestration/dags', 'POST', {
    name: 'DAG歧义旧模板',
    nodes: [
      { id: 'amb', kind: 'agent', title: '歧义节点', prompt: '测试', harnessId: 'claude-code', modelSource: 'inherit', modelId: 'mimo-v2.6-flash', access: 'read_only', outputMode: 'text', x: 0, y: 0 },
    ],
    edges: [],
    reworkRules: [],
  });
  const legacyDagPreview = await ok('/orchestration/dags/preview', 'POST', { workflow: legacyDagTpl.workflow });
  assert.equal(legacyDagPreview.ok, false);
  assert.equal(legacyDagPreview.blockers[0].code, 'model_binding');
  assert.match(legacyDagPreview.blockers[0].message, /未明确来源|重新选择/u);

  // 8d. P1-1 反向复现：Agent 配置了默认共享连接（含 deepseek-flash），旧节点 inherit + deepseek-flash（原生也含同名）必须阻断；
  // 而明确 modelSource: 'native' 保持原生；inherit + '' 明确继承共享连接；inherit + mimo-v2.6-flash（仅在默认共享连接中）一致解析为 CreaOne。
  const sameNameProvider = await ok('/models', 'POST', {
    name: 'DS-Shared', apiType: 'openai-compatible', baseUrl: mimo.url, apiKey: 'sk-mimo-secret',
    models: ['deepseek-flash', 'ds-shared-only-model'],
  });
  const allConnsNow = await ok('/agent-model-connections');
  const dsSharedConn = allConnsNow.find(c => c.providerId === sameNameProvider.id && c.protocol === 'anthropic-messages');
  assert.ok(dsSharedConn);
  await ok('/harnesses/claude-code/config', 'PATCH', {
    executablePath: process.execPath,
    sharedConnectionId: dsSharedConn.id,
    sharedModelId: 'ds-shared-only-model',
  });
  const reversePreflight = await ok('/orchestration/preflight', 'POST', {
    mode: 'full',
    roleOverrides: {
      planner: { harnessId: 'claude-code', modelSource: 'native', modelId: 'deepseek-flash' },
      frontend: { harnessId: 'claude-code', modelSource: 'inherit', modelId: 'deepseek-flash' },
      backend: { harnessId: 'claude-code', modelSource: 'inherit', modelId: '' },
      reviewer: { harnessId: 'claude-code', modelSource: 'inherit', modelId: 'ds-shared-only-model' },
    },
  });
  assert.equal(reversePreflight.ok, false);
  assert.equal(reversePreflight.resolvedRoles.planner.modelSource, 'native');
  assert.equal(reversePreflight.resolvedRoles.frontend.verificationState, 'blocked');
  assert.match(reversePreflight.resolvedRoles.frontend.reason ?? '', /同名原生模型|未明确来源/u);
  assert.equal(reversePreflight.resolvedRoles.backend.modelSource, 'creaone');
  assert.equal(reversePreflight.resolvedRoles.backend.sharedConnectionId, dsSharedConn.id);
  assert.equal(reversePreflight.resolvedRoles.reviewer.modelSource, 'creaone');
  assert.equal(reversePreflight.resolvedRoles.reviewer.sharedConnectionId, dsSharedConn.id);
  // 额外确认：多个 CreaOne 连接都含 mimo-v2.6-flash 时，inherit + mimo-v2.6-flash 同样被歧义阻断
  const multiVendorPreflight = await ok('/orchestration/preflight', 'POST', {
    mode: 'full',
    roleOverrides: {
      planner: { harnessId: 'claude-code', modelSource: 'native', modelId: 'deepseek-flash' },
      frontend: { harnessId: 'claude-code', modelSource: 'inherit', modelId: 'mimo-v2.6-flash' },
      backend: { harnessId: 'claude-code', modelSource: 'native', modelId: 'deepseek-v4-pro' },
      reviewer: { harnessId: 'claude-code', modelSource: 'native', modelId: 'deepseek-flash' },
    },
  });
  assert.equal(multiVendorPreflight.ok, false);
  assert.equal(multiVendorPreflight.resolvedRoles.frontend.verificationState, 'blocked');
  assert.match(multiVendorPreflight.resolvedRoles.frontend.reason ?? '', /未明确来源|重新选择/u);
  // 清理默认共享连接，保持后续测试状态干净
  await ok('/harnesses/claude-code/config', 'PATCH', {
    executablePath: process.execPath,
    sharedConnectionId: '',
    sharedModelId: '',
  });

  // 9. 应用重启恢复：关闭旧运行时并用同一数据目录重启，配置/模板/运行记录完整保留
  runtimeClosed = true;
  await runtime.close();
  runtime2 = await startRuntime({
    host: createKeychain(),
    home,
    externalHarnesses: [claudeAdapter],
  });
  const ok2 = async (path, method = 'GET', body) => {
    const res = await fetch(runtime2.config.baseUrl + path, {
      method,
      headers: { Authorization: 'Bearer ' + runtime2.config.token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return res.json();
  };
  const persistedProfile = await ok2('/orchestration/profile');
  assert.equal(persistedProfile.code, 0);
  assert.equal(persistedProfile.data.roles.frontend.modelSource, 'creaone');
  assert.equal(persistedProfile.data.roles.frontend.sharedConnectionId, mimoConn.id);

  // 10. relay lease 撤销后不可继续请求上游；401 鉴权失败精准分类
  relay2 = await startLocalModelRelay();
  const badAuthLease = relay2.issue({
    connectionId: mimoConn.id,
    revision: 'r-auth',
    protocol: 'anthropic-messages',
    upstreamProtocol: 'openai-chat-completions',
    baseUrl: authFail.url,
    apiKey: 'sk-invalid',
    authMode: 'bearer',
    modelId: 'mimo-v2.6-flash',
  });
  const badAuthRes = await fetch(`${badAuthLease.baseUrl}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': badAuthLease.token },
    body: JSON.stringify({ model: 'mimo-v2.6-flash', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(badAuthRes.status, 401);
  assert.equal(classifyWorkflowFailure({ status: badAuthRes.status, responseBody: await badAuthRes.text() }), 'auth');

  relay2.revoke(badAuthLease.id);
  const revokedRes = await fetch(`${badAuthLease.baseUrl}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': badAuthLease.token },
    body: JSON.stringify({ model: 'mimo-v2.6-flash', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.ok(revokedRes.status === 401 || revokedRes.status === 404, `revoked lease should be rejected, got ${revokedRes.status}`);
});

test('P1-2：自由 DAG 与固定编排仅改 reasoning 或原样回传原连接 ID 不得绕过冻结路由，探测期间取消不复活', { timeout: 60000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-p1-2-'));
  const r1 = await startMockGateway({
    name: 'mimo-r1',
    allowedModels: ['mimo-v2.6-flash'],
    expectedApiKey: 'sk-mimo-secret',
    replyPrefix: 'R1',
  });
  const r2 = await startMockGateway({
    name: 'mimo-r2',
    allowedModels: ['mimo-v2.6-flash'],
    expectedApiKey: 'sk-mimo-secret',
    replyPrefix: 'R2',
  });
  let failOnce = true;
  const traceLog = [];
  const adapter = {
    id: 'claude-code',
    name: 'Claude Code',
    kind: 'builtin',
    capabilities: {
      canBeMaster: true, canInjectMcp: true, supportsResume: true, supportsApprovals: true,
      supportsStreaming: true, supportsOfficeAndBrowser: true, supportsSteering: false, enforcedReadOnly: true,
    },
    async probe() {
      return {
        id: 'claude-code', name: 'Claude Code', available: true, authenticated: true, nativeAuthenticated: true,
        defaultModel: 'deepseek-flash',
        models: [{ id: 'deepseek-flash', label: 'DeepSeek Flash', isDefault: true }],
      };
    },
    async run(request, callbacks) {
      const route = request.modelRoute;
      traceLog.push({ hasRoute: Boolean(route), modelId: route?.modelId ?? request.modelId });
      if (failOnce && request.worker?.role === '目标节点') {
        failOnce = false;
        throw new Error('模拟瞬时失败');
      }
      if (route) {
        const res = await fetch(`${route.baseUrl}/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': route.token, 'anthropic-version': '2023-06-01' },
          body: JSON.stringify({ model: route.modelId, max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.equal(res.status, 200);
        await res.text();
      }
      callbacks.bind('mock-p1-2');
      callbacks.delivered?.();
      const text = request.worker?.role === 'planner'
        ? '# 规格书\n\n测试\n\n# 任务拆解\n- 执行'
        : request.worker?.role === 'reviewer'
          ? '审测结果\n```json\n' + JSON.stringify({
            passed: true, summary: 'ok', issues: [],
            roleReviews: [{ role: 'frontend', decision: 'no_change_required', reason: 'test' }],
          }) + '\n```'
          : '完成';
      callbacks.emit('text_delta', { delta: text });
    },
  };
  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [adapter] });
  let repoDir;
  t.after(async () => {
    await runtime.close();
    await Promise.allSettled([r1.close(), r2.close()]);
    if (repoDir) rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const api = async (path, method = 'GET', body) => {
    const res = await fetch(runtime.config.baseUrl + path, {
      method,
      headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return res.json();
  };
  const ok = async (path, method = 'GET', body) => {
    const res = await api(path, method, body);
    assert.equal(res.code, 0, `${method} ${path} failed: ${res.message}`);
    return res.data;
  };
  await ok('/harnesses/claude-code/config', 'PATCH', { executablePath: process.execPath });
  const provider = await ok('/models', 'POST', {
    name: 'MiMo-R', apiType: 'openai-compatible', baseUrl: r1.url, apiKey: 'sk-mimo-secret', models: ['mimo-v2.6-flash'],
  });
  const conn = (await ok('/agent-model-connections')).find(c => c.providerId === provider.id && c.protocol === 'anthropic-messages');
  assert.ok(conn);

  // 启动自由 DAG 并冻结 r1
  const tpl = await ok('/orchestration/dags', 'POST', {
    name: '冻结路由防绕过测试',
    nodes: [
      { id: 't', kind: 'agent', title: '目标节点', prompt: '执行', harnessId: 'claude-code', modelSource: 'creaone', sharedConnectionId: conn.id, modelId: 'mimo-v2.6-flash', access: 'read_only', outputMode: 'text', x: 0, y: 0 },
    ],
    edges: [],
    reworkRules: [],
  });
  const sess = await ok('/sessions', 'POST', { workspaceId: PERSONAL_WORKSPACE_ID });
  const dagRun = await ok(`/sessions/${sess.id}/dags`, 'POST', { graphId: tpl.graphId, revision: tpl.revision, prompt: 'test' });
  let blocked = dagRun;
  for (let i = 0; i < 200; i++) {
    blocked = await ok(`/dag-runs/${dagRun.id}`);
    if (blocked.status === 'blocked') break;
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(blocked.status, 'blocked');

  // 将供应商地址从 r1 改成 r2
  await ok('/models', 'POST', {
    id: provider.id, name: 'MiMo-R', apiType: 'openai-compatible', baseUrl: r2.url, apiKey: 'sk-mimo-secret', models: ['mimo-v2.6-flash'],
  });

  // 1) 仅传 reasoning=high 必须被 40901 阻断，r2 收到 0 次请求
  const onlyReasoning = await api(`/dag-runs/${dagRun.id}/retry`, 'POST', {
    nodeId: 't', expectedRevision: blocked.revision, reasoning: 'high',
  });
  assert.equal(onlyReasoning.code, 40901);
  assert.equal(r2.requests.length, 0);

  // 2) 原样回传原连接 ID 但不传 confirmRouteChange=true 同样必须阻断
  const sameConnNoConfirm = await api(`/dag-runs/${dagRun.id}/retry`, 'POST', {
    nodeId: 't', expectedRevision: blocked.revision,
    harnessId: 'claude-code', modelSource: 'creaone', sharedConnectionId: conn.id, modelId: 'mimo-v2.6-flash', reasoning: 'high',
  });
  assert.equal(sameConnNoConfirm.code, 40901);
  assert.equal(r2.requests.length, 0);

  // 3) 显式 confirmRouteChange=true 才允许重绑到 r2 并成功完成
  await ok(`/dag-runs/${dagRun.id}/retry`, 'POST', {
    nodeId: 't', expectedRevision: blocked.revision,
    harnessId: 'claude-code', modelSource: 'creaone', sharedConnectionId: conn.id, modelId: 'mimo-v2.6-flash',
    reasoning: 'high', confirmRouteChange: true,
  });
  let done = blocked;
  for (let i = 0; i < 200; i++) {
    done = await ok(`/dag-runs/${dagRun.id}`);
    if (['completed', 'blocked', 'failed', 'cancelled'].includes(done.status)) break;
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(done.status, 'completed', done.error);
  assert.equal(r2.requests.length, 1);

  // 4) 固定编排同样防绕过：冻结 r2，再改回 r1，只传 reasoning=high 必须暂停在 model_route_changed
  repoDir = mkdtempSync(join(tmpdir(), 'creaone-p1-2-repo-'));
  writeFileSync(join(repoDir, 'README.md'), '# test\n');
  const codingWs = await ok('/workspaces', 'POST', { name: 'P1-2工作区', rootPath: repoDir, kind: 'coding' });
  const wfSess = await ok('/sessions', 'POST', { workspaceId: codingWs.id });
  await ok('/orchestration/profile', 'PATCH', {
    requirePlanApproval: false,
    roles: {
      planner: { harnessId: 'claude-code', modelSource: 'creaone', sharedConnectionId: conn.id, modelId: 'mimo-v2.6-flash' },
      frontend: { harnessId: 'claude-code', modelSource: 'native', modelId: 'deepseek-flash' },
      backend: { harnessId: 'claude-code', modelSource: 'native', modelId: 'deepseek-flash' },
      reviewer: { harnessId: 'claude-code', modelSource: 'native', modelId: 'deepseek-flash' },
    },
  });
  const wfRun = await ok(`/sessions/${wfSess.id}/workflows`, 'POST', { prompt: '测试', mode: 'frontend_only' });
  let wfDone = wfRun;
  for (let i = 0; i < 200; i++) {
    const list = await ok(`/sessions/${wfSess.id}/workflows`);
    wfDone = list.find(item => item.id === wfRun.id);
    if (['completed', 'halted', 'failed', 'cancelled'].includes(wfDone.status)) break;
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(wfDone.status, 'completed');
  await ok('/models', 'POST', {
    id: provider.id, name: 'MiMo-R', apiType: 'openai-compatible', baseUrl: r1.url, apiKey: 'sk-mimo-secret', models: ['mimo-v2.6-flash'],
  });
  r1.requests.length = 0;
  const wfBlocked = await ok(`/workflows/${wfDone.id}/stages/planner/retry`, 'POST', { reasoning: 'high' });
  assert.equal(wfBlocked.run.haltReason, 'model_route_changed');
  assert.equal(r1.requests.length, 0);

  const wfConfirmed = await ok(`/workflows/${wfDone.id}/stages/planner/retry`, 'POST', {
    harnessId: 'claude-code', modelSource: 'creaone', sharedConnectionId: conn.id, modelId: 'mimo-v2.6-flash',
    reasoning: 'high', confirmRouteChange: true,
  });
  assert.equal(wfConfirmed.retryError, null);
  assert.equal(r1.requests.length, 1);
});

test('P1-2：自由 DAG 探测期间取消运行后异步返回不得复活', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-dag-cancel-'));
  const store = new Store(join(home, 'test.db'));
  let engine;
  t.after(() => {
    engine?.close();
    store.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const { DagWorkflowEngine } = await import('../src/runtime/workflow-dag-engine.ts');
  const probeGate = Promise.withResolvers();
  let probeCalls = 0;
  engine = new DagWorkflowEngine({
    store,
    orchestrator: {
      dispatchTask: () => { throw new Error('should not dispatch'); },
      waitTasks: async () => [],
      cancelSessionTask: async () => ({ cancelled: true, task: { status: 'cancelled' } }),
    },
    publish: () => {},
    assertCanStart: () => {},
    probeHarness: async () => {
      probeCalls += 1;
      // 仅阻塞 retry 阶段触发的探测；start 阶段 preflight 直接放行。
      if (probeCalls >= 2) await probeGate.promise;
      return { name: 'Claude Code', available: true, authenticated: true, nativeAuthenticated: true, nativeModelIds: ['deepseek-flash'] };
    },
  });
  const tpl = engine.createTemplate({
    engine: 'dag-v1',
    name: '取消防复活',
    description: '',
    globalPrompt: '',
    trigger: { mode: 'manual', useWhen: '', examples: [], workspaceIds: [], includeGroups: [], excludePhrases: [] },
    nodes: [{
      id: 'a', kind: 'agent', title: 'A', modulePrompt: '', prompt: 'hi',
      harnessId: 'claude-code', modelId: 'deepseek-flash', modelSource: 'native',
      access: 'read_only', outputMode: 'text', outputFormat: '', assignmentTargets: [], approvalMessage: '', x: 0, y: 0,
    }],
    edges: [], reworkRules: [], requiredActions: [],
    execution: { maxConcurrency: 4, requireIsolationForParallelWrites: true },
  });
  const sess = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, title: 'cancel-test', harnessId: 'creaone-native', permissionMode: 'standard' });
  const run = await engine.start(sess.id, {
    graphId: tpl.graphId, revision: tpl.revision, prompt: 'test',
    triggerSource: 'manual', triggerReason: 'cancel-guard-test',
  });
  const current = engine.run(run.id);
  current.status = 'blocked';
  current.state.nodes.a.status = 'failed';
  store.run('UPDATE dag_workflow_runs SET status=?, state_json=?, revision=revision+1 WHERE id=?',
    current.status, JSON.stringify(current.state), run.id);
  const blocked = engine.run(run.id);
  const retryPromise = engine.retry(run.id, 'a', blocked.revision, {
    harnessId: 'claude-code', modelSource: 'native', modelId: 'deepseek-v4-pro', confirmRouteChange: true,
  });
  await engine.abort(run.id);
  probeGate.resolve();
  await assert.rejects(Promise.resolve(retryPromise), /已停止|已取消/u);
  assert.equal(engine.run(run.id).status, 'cancelled');
});

test('SharedModelRouter 多 Agent 路由契约校验与未支持引擎拦截', async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-router-contract-'));
  const store = new Store(join(home, 'test.db'));
  const host = createKeychain();
  const relay = await startLocalModelRelay();
  let openCodeVersion = '1.2.3';
  const router = new SharedModelRouter(store, host, relay, undefined, {
    harnessVersion: id => id === 'opencode' ? openCodeVersion : null,
  });
  t.after(async () => {
    await relay.close();
    store.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const openaiProvider = store.saveProvider({
    name: 'OpenAI Official', apiType: 'openai', baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-openai-test', models: ['gpt-5'],
  }, host);
  const compatProvider = store.saveProvider({
    name: 'MiMo Compat', apiType: 'openai-compatible', baseUrl: 'https://api.mimo.example/v1',
    apiKey: 'sk-mimo-test', models: ['mimo-v2.6-flash'],
  }, host);

  const conns = router.publicConnections();
  const codexConn = conns.find(c => c.providerId === openaiProvider.id && c.protocol === 'openai-responses');
  const piConn = conns.find(c => c.providerId === compatProvider.id && c.protocol === 'anthropic-messages');
  const chatConn = conns.find(c => c.providerId === compatProvider.id && c.protocol === 'openai-chat-completions');

  assert.ok(codexConn && piConn && chatConn);
  assert.equal(router.canUse('codex', codexConn.id, 'gpt-5'), true);
  assert.equal(router.canUse('codex', chatConn.id, 'mimo-v2.6-flash'), false);
  assert.equal(router.canUse('pi', piConn.id, 'mimo-v2.6-flash'), true);
  assert.equal(router.canUse('mimo-code', chatConn.id, 'mimo-v2.6-flash'), true);
  assert.equal(router.canUse('omp', chatConn.id, 'mimo-v2.6-flash'), true);
  assert.equal(router.canUse('deepseek-harness', chatConn.id, 'mimo-v2.6-flash'), true);
  assert.equal(router.canUse('opencode', chatConn.id, 'mimo-v2.6-flash'), true);

  // OpenCode 2.x 必须拒绝共享模型
  openCodeVersion = '2.0.1';
  assert.equal(router.canUse('opencode', chatConn.id, 'mimo-v2.6-flash'), false);
  openCodeVersion = '1.2.3';

  // 未支持共享模型的引擎不得伪装支持
  for (const unsupported of ['qwen-code', 'gemini-cli', 'antigravity', 'zcode']) {
    assert.equal(router.canUse(unsupported, chatConn.id, 'mimo-v2.6-flash'), false);
    assert.equal(router.canUse(unsupported, piConn.id, 'mimo-v2.6-flash'), false);
  }

  // 自主协同 Worker 继承主对话共享路由契约检查（OrchestratorEngine）
  const dispatched = [];
  const registry = {
    has: id => id === 'claude-code',
    get: () => ({
      id: 'claude-code', name: 'Claude Code', kind: 'builtin',
      capabilities: { enforcedReadOnly: true, writesBypassApproval: false, supportsWriteWorker: true },
      run: async req => { dispatched.push(req); },
    }),
    retain: () => () => {},
    resolveExecutable: () => process.execPath,
  };
  const orchestrator = new OrchestratorEngine({
    store, registry, sharedModels: router, publish: () => {}, home,
    checkpoints: { capture: async () => null },
    gate: { request: async () => 'allow_once' },
    isMasterActive: () => true,
  });
  const ws = store.workspace(PERSONAL_WORKSPACE_ID);
  const sess = store.createSession({ workspaceId: ws.id, title: '自主协同测试', harnessId: 'claude-code', permissionMode: 'standard' });
  const masterBinding = router.resolveModelBinding('claude-code', {
    modelSource: 'creaone', sharedConnectionId: piConn.id, modelId: 'mimo-v2.6-flash',
  }).binding;
  assert.ok(masterBinding);
  const task = orchestrator.dispatchTask({
    sessionId: sess.id, turnId: 't-1', masterHarness: 'claude-code', depth: 0,
    masterModelBinding: masterBinding,
  }, {
    workerHarness: 'claude-code', role: '分析员', taskPrompt: '分析路由', mode: 'read_only',
  });
  assert.equal(task.modelSource, 'creaone');
  assert.equal(task.sharedConnectionId, piConn.id);
  assert.equal(task.providerName, 'MiMo Compat');
});
