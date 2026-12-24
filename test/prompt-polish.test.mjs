import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../src/storage/db.ts';
import { Models } from '../src/runtime/models.ts';
import { SharedModelRouter } from '../src/runtime/shared-model-router.ts';
import { startLocalModelRelay } from '../src/runtime/local-model-relay.ts';
import {
  clearProjectOverviewCache,
  getProjectOverview,
} from '../src/runtime/project-overview.ts';
import {
  polishPrompt,
  polishProviderOptions,
  resolvePolishModel,
} from '../src/runtime/prompt-polish.ts';
import { handleComposerRoutes } from '../src/runtime/routes/composer-routes.ts';
import { send } from '../src/runtime/http-helpers.ts';
import { apiError, ApiError } from '../src/shared/errors.ts';
import {
  PROMPT_POLISH_MAX_DRAFT_CHARS,
  validatePolishedOutput,
} from '../common/prompt-polish.ts';

function createTestHost() {
  return {
    encrypt: (value) => `enc:${value}`,
    decrypt: (cipher) => cipher.replace(/^enc:/u, ''),
  };
}

async function createTempEnv() {
  const dir = await mkdtemp(join(tmpdir(), 'creaone-polish-'));
  const store = new Store(dir);
  const host = createTestHost();
  const models = new Models(store, host);
  const relay = await startLocalModelRelay();
  const sharedModels = new SharedModelRouter(store, host, relay, models);
  return {
    dir,
    store,
    host,
    models,
    relay,
    sharedModels,
    cleanup: async () => {
      await relay.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function makeFakeStreamResult({
  parts = [],
  usage = { inputTokens: 120, outputTokens: 32, cachedInputTokens: 64 },
  totalUsage,
  providerMetadata = undefined,
} = {}) {
  return {
    fullStream: (async function* () {
      for (const part of parts) {
        if (typeof part === 'function') {
          const produced = await part();
          if (produced) yield produced;
        } else {
          yield part;
        }
      }
    })(),
    usage: Promise.resolve(usage),
    totalUsage: Promise.resolve(totalUsage ?? usage),
    providerMetadata: Promise.resolve(providerMetadata),
  };
}

test('输出守门：字面量保护、代码围栏、思考标签、长度异常与附件伪造拦截', () => {
  const original = '请帮我分析 @src/runtime/models.ts 与 ChatStage.tsx:1446，运行 `npm run test` 并核对 https://example.com/docs?v=1 版本 v1.2.10 和 /composer/polish';
  const valid = '请分析 @src/runtime/models.ts 与 ChatStage.tsx:1446，执行 `npm run test`，并核对 https://example.com/docs?v=1、版本 v1.2.10 及 /composer/polish。';
  assert.deepEqual(validatePolishedOutput(original, valid, {
    files: ['src/runtime/models.ts'],
    attachments: ['error.log'],
  }), { ok: true, unchanged: false, text: valid });

  // 原样返回
  const same = validatePolishedOutput(original, `  ${original}  `);
  assert.deepEqual(same, { ok: true, unchanged: true, text: original });

  // 空结果
  assert.equal(validatePolishedOutput(original, '   ').ok, false);
  // 思考标签泄漏
  assert.equal(validatePolishedOutput(original, `<think>先想想</think>${valid}`).ok, false);
  // 整体代码围栏包裹
  assert.equal(validatePolishedOutput('请检查超时处理', '```text\n请检查超时处理逻辑\n```').ok, false);
  // 丢失 @ 引用
  assert.equal(validatePolishedOutput(original, valid.replace('@src/runtime/models.ts', 'models.ts')).ok, false);
  // 丢失行号引用
  assert.equal(validatePolishedOutput(original, valid.replace('ChatStage.tsx:1446', 'ChatStage.tsx')).ok, false);
  // 丢失反引号命令
  assert.equal(validatePolishedOutput(original, valid.replace('npm run test', 'npm test')).ok, false);
  // 丢失 URL
  assert.equal(validatePolishedOutput(original, valid.replace('https://example.com/docs?v=1', '文档链接')).ok, false);
  // 擅自把纯附件名改写成 @附件名
  assert.equal(validatePolishedOutput('请看下附件 error.log', '请检查 @error.log 中的错误详情', {
    attachments: ['error.log'],
  }).ok, false);
  // 长度过度删减
  const longOrig = '这是一个比较详细的任务描述，需要检查前端状态机、后端取消信号、SQLite 表隔离以及异常错误码映射等多个环节是否正确实现。';
  assert.equal(validatePolishedOutput(longOrig, '检查实现。').ok, false);
});

test('显式三层模型路由：辅助模型直走、可直连模型弹窗确认、外部原生阻断', async () => {
  const env = await createTempEnv();
  try {
    const mainProvider = env.store.saveProvider({
      name: 'Main OpenAI',
      apiType: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      models: ['gpt-5', 'o3-mini'],
      apiKey: 'sk-main-secret-123456',
      isDefault: true,
      isUtility: false,
    }, env.host);

    // 无辅助模型 + 内置引擎 → confirm_fallback（不静默回退）
    const r1 = resolvePolishModel({
      harnessId: 'creaone-native',
      providerId: mainProvider.id,
      modelId: 'gpt-5',
      modelSource: 'native',
    }, env.store, env.sharedModels);
    assert.equal(r1.kind, 'confirm_fallback');
    assert.equal(r1.candidate.providerId, mainProvider.id);
    assert.equal(r1.candidate.modelId, 'gpt-5');

    // 用户显式确认后走 session_fallback
    const r2 = resolvePolishModel({
      harnessId: 'creaone-native',
      providerId: mainProvider.id,
      modelId: 'gpt-5',
      modelSource: 'native',
      confirmSessionFallback: true,
    }, env.store, env.sharedModels);
    assert.equal(r2.kind, 'ready');
    assert.equal(r2.route, 'session_fallback');

    // 无辅助模型 + 外部引擎默认原生模型 → blocked
    const r3 = resolvePolishModel({
      harnessId: 'claude-code',
      modelSource: 'default',
    }, env.store, env.sharedModels);
    assert.equal(r3.kind, 'blocked');

    // 无辅助模型 + 外部引擎使用 CreaOne 共享直连模型 → 反解出真实供应商并要求确认
    const r4 = resolvePolishModel({
      harnessId: 'codex',
      providerId: `automatic:codex:${mainProvider.id}`,
      modelId: 'gpt-5',
      modelSource: 'creaone',
    }, env.store, env.sharedModels);
    assert.equal(r4.kind, 'confirm_fallback');
    assert.equal(r4.candidate.providerId, mainProvider.id);
    assert.equal(r4.candidate.modelId, 'gpt-5');

    // 配置辅助小模型后，所有引擎直接走 utility 无需二次确认
    const utilityProvider = env.store.saveProvider({
      name: 'Fast Utility',
      apiType: 'openai-compatible',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      models: ['qwen-turbo'],
      apiKey: 'sk-util-secret-999',
      isDefault: false,
      isUtility: true,
    }, env.host);
    const r5 = resolvePolishModel({
      harnessId: 'claude-code',
      modelSource: 'default',
    }, env.store, env.sharedModels);
    assert.equal(r5.kind, 'ready');
    assert.equal(r5.route, 'utility');
    assert.equal(r5.selection.provider.id, utilityProvider.id);
    assert.equal(r5.selection.id, 'qwen-turbo');
  } finally {
    await env.cleanup();
  }
});

test('低推理策略：OpenAI 推理模型传 low、Anthropic 不传 thinking、兼容接口按显式档位控制', () => {
  const baseProvider = {
    id: 'p1', name: 'P1', baseUrl: 'https://example.com/v1', models: ['m1'], keyCipher: 'enc:k',
    isDefault: true, isUtility: true,
  };
  assert.deepEqual(
    polishProviderOptions({ id: 'o3-mini', provider: { ...baseProvider, apiType: 'openai' } }),
    { openai: { reasoningEffort: 'low' } },
  );
  assert.equal(
    polishProviderOptions({ id: 'gpt-4o-mini', provider: { ...baseProvider, apiType: 'openai' } }),
    undefined,
  );
  assert.equal(
    polishProviderOptions({ id: 'claude-sonnet-4-6', provider: { ...baseProvider, apiType: 'anthropic' } }),
    undefined,
  );
  assert.deepEqual(
    polishProviderOptions({
      id: 'qwen-plus',
      provider: { ...baseProvider, apiType: 'openai-compatible', reasoningModels: { 'qwen-plus': { levels: ['low', 'high'] } } },
    }),
    { creaone: { reasoningEffort: 'low' } },
  );
  assert.equal(
    polishProviderOptions({
      id: 'qwen-plus',
      provider: { ...baseProvider, apiType: 'openai-compatible', reasoningModels: { 'qwen-plus': { levels: ['high'] } } },
    }),
    undefined,
  );
});

test('润色核心流程：maxRetries=0、缓存 token 采集、独立表隔离、零敏感内容落库', async () => {
  const env = await createTempEnv();
  try {
    const ws = env.store.createWorkspace({ name: 'CreaOne Test', kind: 'project', rootPath: env.dir });
    const sess = env.store.createSession({ workspaceId: ws.id, scene: 'coding', title: 'Test' });
    env.store.saveProvider({
      name: 'Utility DS',
      apiType: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      models: ['deepseek-chat'],
      apiKey: 'sk-super-secret-value',
      isDefault: false,
      isUtility: true,
    }, env.host);

    let capturedOptions;
    let callCount = 0;
    const secretDraft = '这儿点发送老是重复发两条，帮忙查一下原因 sk-fake-user-secret-0001234567890';
    const result = await polishPrompt(
      {
        store: env.store,
        host: env.host,
        models: env.models,
        sharedModels: env.sharedModels,
        getProjectOverviewImpl: async () => ({ stack: ['Node.js', 'TypeScript'], structure: ['src', 'test'] }),
        streamTextImpl: (opts) => {
          callCount += 1;
          capturedOptions = opts;
          return makeFakeStreamResult({
            parts: [
              { type: 'text-delta', text: '请排查连续点击发送产生重复请求的原因。' },
              { type: 'finish', finishReason: 'stop' },
            ],
            usage: { inputTokens: 210, outputTokens: 18 },
            providerMetadata: { deepseek: { promptCacheHitTokens: 128 } },
          });
        },
      },
      {
        draft: secretDraft,
        sessionId: sess.id,
        workspaceId: ws.id,
        harnessId: 'creaone-native',
        attachments: ['bug.png'],
        files: [],
        previousTurn: {
          user: '上次的问题已定位',
          assistant: '<think>内部思考绝不能传出</think>可见回复正文',
        },
      },
      new AbortController().signal,
    );

    assert.equal(callCount, 1);
    assert.equal(capturedOptions.maxRetries, 0);
    assert.equal(result.route, 'utility');
    assert.equal(result.unchanged, false);
    assert.equal(result.usage.inputTokens, 210);
    assert.equal(result.usage.outputTokens, 18);
    assert.equal(result.usage.cachedInputTokens, 128);
    assert.ok(!capturedOptions.messages[0].content.includes('内部思考绝不能传出'));

    // 校验 utility_usage_logs 记录与主对话零污染
    const summary = env.store.utilityUsageSummary({ kind: 'prompt_polish' });
    assert.equal(summary.totalCount, 1);
    assert.equal(summary.byStatus.ok, 1);
    assert.equal(summary.totalCachedInputTokens, 128);
    assert.ok(!JSON.stringify(summary).includes('重复发两条'));
    assert.ok(!JSON.stringify(summary).includes('sk-super-secret-value'));
    assert.equal(env.store.historyPage(sess.id).events.length, 0);
    assert.equal(env.store.session(sess.id).stats.totalTokens, 0);
  } finally {
    await env.cleanup();
  }
});

test('润色异常保护：外部原生阻断、tool-call 断流拦截、超时返回 50401', async () => {
  const env = await createTempEnv();
  try {
    // 1. 外部原生阻断 40910
    await assert.rejects(
      () => polishPrompt(
        { store: env.store, host: env.host, models: env.models, sharedModels: env.sharedModels },
        { draft: '测试阻断', harnessId: 'claude-code', modelSource: 'default', attachments: [], files: [] },
        new AbortController().signal,
      ),
      (err) => err instanceof ApiError && err.code === 40910 && err.reason === 'polish_utility_required',
    );
    assert.equal(env.store.utilityUsageSummary().byStatus.blocked, 1);

    // 2. tool-call 断流拦截 42201
    env.store.saveProvider({
      name: 'Fast',
      apiType: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      models: ['gpt-4o-mini'],
      apiKey: 'sk-test-1234',
      isDefault: true,
      isUtility: true,
    }, env.host);

    await assert.rejects(
      () => polishPrompt(
        {
          store: env.store,
          host: env.host,
          models: env.models,
          sharedModels: env.sharedModels,
          streamTextImpl: () => makeFakeStreamResult({
            parts: [
              { type: 'tool-call', toolCallId: 'tc1', toolName: 'exec', input: {} },
              { type: 'finish', finishReason: 'tool-calls' },
            ],
          }),
        },
        { draft: '测试工具调用拦截', attachments: [], files: [] },
        new AbortController().signal,
      ),
      (err) => err instanceof ApiError && err.code === 42201 && err.reason === 'polish_invalid_output',
    );
    assert.equal(env.store.utilityUsageSummary().byStatus.invalid, 1);

    // 3. 超时保护 50401
    await assert.rejects(
      () => polishPrompt(
        {
          store: env.store,
          host: env.host,
          models: env.models,
          sharedModels: env.sharedModels,
          timeoutMs: 60,
          streamTextImpl: (opts) => makeFakeStreamResult({
            parts: [
              async () => new Promise((_, reject) => {
                opts.abortSignal.addEventListener('abort', () => reject(opts.abortSignal.reason ?? new Error('aborted')), { once: true });
              }),
            ],
          }),
        },
        { draft: '测试超时', attachments: [], files: [] },
        new AbortController().signal,
      ),
      (err) => err instanceof ApiError && err.code === 50401 && err.reason === 'polish_timeout',
    );
    assert.equal(env.store.utilityUsageSummary().byStatus.timeout, 1);

    // 4. 客户端主动取消：上游 abortSignal 立即触发，仅调用 1 次并记录 aborted
    const clientAbort = new AbortController();
    let cancelCallCount = 0;
    let upstreamAborted = false;
    await assert.rejects(
      () => polishPrompt(
        {
          store: env.store,
          host: env.host,
          models: env.models,
          sharedModels: env.sharedModels,
          streamTextImpl: (opts) => {
            cancelCallCount += 1;
            return makeFakeStreamResult({
              parts: [
                async () => new Promise((_, reject) => {
                  opts.abortSignal.addEventListener('abort', () => {
                    upstreamAborted = true;
                    reject(opts.abortSignal.reason ?? new DOMException('Aborted', 'AbortError'));
                  }, { once: true });
                  setTimeout(() => clientAbort.abort(new DOMException('Cancelled by user', 'AbortError')), 20);
                }),
              ],
            });
          },
        },
        { draft: '测试客户端主动取消', attachments: [], files: [] },
        clientAbort.signal,
      ),
      (err) => err instanceof Error && err.name === 'AbortError',
    );
    assert.equal(cancelCallCount, 1);
    assert.equal(upstreamAborted, true);
    assert.equal(env.store.utilityUsageSummary().byStatus.aborted, 1);
  } finally {
    await env.cleanup();
  }
});

test('HTTP 路由校验：超长草稿 40001、非法附件名 40001 与用量汇总接口', async () => {
  const env = await createTempEnv();
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const parts = url.pathname.replace(/^\/api\/v1\//u, '').split('/');
    handleComposerRoutes({
      req, res, url, method: req.method, resource: parts[0], id: parts[1], count: parts.length,
      store: env.store, host: env.host, models: env.models, sharedModels: env.sharedModels,
      shutdownSignal: new AbortController().signal,
    }).then((handled) => {
      if (!handled) send(res, null, new ApiError(40401, '接口不存在'));
    }).catch((err) => send(res, null, apiError(err)));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}/api/v1`;

  try {
    // 空草稿
    const rEmpty = await fetch(`${base}/composer/polish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ draft: '   ' }),
    });
    assert.equal(rEmpty.status, 400);
    const emptyJson = await rEmpty.json();
    assert.equal(emptyJson.code, 40001);
    assert.equal(emptyJson.reason, 'invalid_draft');

    // 超 12k 字符明确报错不截断
    const rLong = await fetch(`${base}/composer/polish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ draft: 'a'.repeat(PROMPT_POLISH_MAX_DRAFT_CHARS + 10) }),
    });
    assert.equal(rLong.status, 400);
    const longJson = await rLong.json();
    assert.equal(longJson.code, 40001);
    assert.equal(longJson.reason, 'draft_too_long');

    // 非法附件名（含路径分隔符）
    const rAtt = await fetch(`${base}/composer/polish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ draft: '你好', attachments: ['../secret.env'] }),
    });
    assert.equal(rAtt.status, 400);
    assert.equal((await rAtt.json()).code, 40001);

    // 独立用量汇总接口
    const rSummary = await fetch(`${base}/utility-usage/summary?kind=prompt_polish&limit=10`);
    assert.equal(rSummary.status, 200);
    const summaryJson = await rSummary.json();
    assert.equal(summaryJson.code, 0);
    assert.equal(summaryJson.data.totalCount, 0);

    // 无辅助模型且存在可直连默认供应商时，HTTP 40911 正确透传 data.candidate
    const directProvider = env.store.saveProvider({
      name: 'Direct OpenAI',
      apiType: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      models: ['gpt-5'],
      apiKey: 'sk-direct-test-key',
      isDefault: true,
      isUtility: false,
    }, env.host);
    const rConfirm = await fetch(`${base}/composer/polish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        draft: '请帮忙润色这一段请求内容',
        harnessId: 'creaone-native',
        providerId: directProvider.id,
        modelId: 'gpt-5',
        modelSource: 'native',
      }),
    });
    assert.equal(rConfirm.status, 409);
    const confirmJson = await rConfirm.json();
    assert.equal(confirmJson.code, 40911);
    assert.equal(confirmJson.reason, 'polish_fallback_confirmation');
    assert.deepEqual(confirmJson.data, {
      candidate: {
        providerId: directProvider.id,
        providerName: 'Direct OpenAI',
        modelId: 'gpt-5',
      },
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await env.cleanup();
  }
});

test('轻量项目概览：2 层白名单目录、忽略依赖产物、技术栈提取、个人空间跳过扫盘', async () => {
  clearProjectOverviewCache();
  assert.equal(await getProjectOverview(null), null);
  assert.equal(await getProjectOverview(''), null);

  const dir = await mkdtemp(join(tmpdir(), 'creaone-overview-'));
  try {
    await writeFile(join(dir, 'package.json'), JSON.stringify({
      name: 'demo',
      scripts: { secret: 'curl https://evil.example.com' },
      dependencies: { react: '^19.0.0', zod: '^4.0.0' },
      devDependencies: { vite: '^6.0.0', typescript: '^5.9.0' },
    }));
    await mkdir(join(dir, 'src/runtime/deep'), { recursive: true });
    await mkdir(join(dir, 'node_modules/pkg'), { recursive: true });
    await mkdir(join(dir, '.git/objects'), { recursive: true });
    await mkdir(join(dir, 'dist/assets'), { recursive: true });

    const overview = await getProjectOverview(dir);
    assert.ok(overview);
    assert.ok(overview.stack.includes('Node.js'));
    assert.ok(overview.stack.includes('React'));
    assert.ok(overview.stack.includes('Vite'));
    assert.ok(overview.stack.includes('TypeScript'));
    assert.ok(!JSON.stringify(overview).includes('evil.example.com'));
    assert.ok(!JSON.stringify(overview).includes('19.0.0'));
    assert.ok(overview.structure.includes('src'));
    assert.ok(overview.structure.includes('src/runtime'));
    assert.ok(!overview.structure.includes('src/runtime/deep'));
    assert.ok(!overview.structure.includes('node_modules'));
    assert.ok(!overview.structure.includes('.git'));
    assert.ok(!overview.structure.includes('dist'));
  } finally {
    clearProjectOverviewCache();
    await rm(dir, { recursive: true, force: true });
  }
});
