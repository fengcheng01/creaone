import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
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
  MAX_PROJECT_MANIFEST_BYTES,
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
  detectObviousDraftCredentials,
  shouldIncludeProjectContext,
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

test('输出守门：代码块、Windows 路径、版本号、数值单位、命令、引用完整集合与只读边界保护', () => {
  const original = [
    '请帮我分析 @src/runtime/models.ts 与 ChatStage.tsx:1446，检查 D:\\github\\creaone\\src\\app.ts、版本 v1.2.10、超时 45s 与 64KB 限制，运行 npm run test 并核对 https://example.com/docs?v=1 和 /composer/polish，别改代码也别提交。',
    '```ts',
    'const timeout = 45_000;',
    '```',
  ].join('\n');
  const valid = [
    '请分析 @src/runtime/models.ts 与 ChatStage.tsx:1446，核对 D:\\github\\creaone\\src\\app.ts、版本 v1.2.10、45 s 超时与 64KB 限制，执行 npm run test，并查看 https://example.com/docs?v=1 与 /composer/polish；仅做分析，不要修改代码或提交。',
    '```ts',
    'const timeout = 45_000;',
    '```',
  ].join('\n');
  assert.deepEqual(validatePolishedOutput(original, valid, {
    files: ['src/runtime/models.ts'],
    attachments: ['error.log'],
  }), {
    ok: true,
    unchanged: false,
    text: valid,
    requiresConfirmation: true,
    confirmationReason: '原文包含明确限制、只读审查或建议性要求，请对比原文与润色结果后确认替换',
  });

  // 原样返回
  assert.deepEqual(validatePolishedOutput(original, `  ${original}  `), { ok: true, unchanged: true, text: original });
  // 空结果 / 思考标签 / 外层代码围栏
  assert.equal(validatePolishedOutput(original, '   ').ok, false);
  assert.equal(validatePolishedOutput(original, `<think>先想想</think>${valid}`).ok, false);
  assert.equal(validatePolishedOutput('请检查超时处理', '```text\n请检查超时处理逻辑\n```').ok, false);
  // 代码块被改动
  assert.equal(validatePolishedOutput(original, valid.replace('45_000', '30_000')).ok, false);
  // Windows 路径 / 版本号 / 数值单位 / 命令丢失
  assert.equal(validatePolishedOutput(original, valid.replace('D:\\github\\creaone\\src\\app.ts', 'app.ts')).ok, false);
  assert.equal(validatePolishedOutput(original, valid.replace('v1.2.10', '最新版')).ok, false);
  assert.equal(validatePolishedOutput(original, valid.replace('64KB', '64兆')).ok, false);
  assert.equal(validatePolishedOutput(original, valid.replace('npm run test', '运行测试')).ok, false);
  // 引用丢失、凭空新增与重复
  assert.equal(validatePolishedOutput(original, valid.replace('@src/runtime/models.ts', 'models.ts')).ok, false);
  assert.equal(validatePolishedOutput(original, valid.replace('ChatStage.tsx:1446', 'ChatStage.tsx')).ok, false);
  assert.equal(validatePolishedOutput(original, `${valid} @src/extra/fake.ts`).ok, false);
  assert.equal(validatePolishedOutput(original, `${valid} @src/runtime/models.ts`).ok, false);
  // 擅自把纯附件名改写成 @附件名
  assert.equal(validatePolishedOutput('请看下附件 error.log', '请检查 @error.log 中的错误详情', {
    attachments: ['error.log'],
  }).ok, false);
  // 只读边界下擅自新增修改/提交/推送指令
  assert.equal(
    validatePolishedOutput('先帮我分析一下超时逻辑，不要改代码', '请分析超时逻辑并直接修改代码后提交 git commit。').ok,
    false,
  );
  // P2-1 回归：字面量完整边界匹配（禁止子串误放行与含空格 Windows 路径被改）
  assert.equal(validatePolishedOutput('请检查 45s 超时逻辑', '请检查 145s 超时逻辑').ok, false);
  assert.equal(validatePolishedOutput('请核对版本 v1.2.10 的变更', '请核对版本 v1.2.100 的变更').ok, false);
  assert.equal(validatePolishedOutput('接口超时45s后返回错误', '接口超时60s后返回错误').ok, false);
  assert.equal(
    validatePolishedOutput(
      '检查 "C:\\Program Files\\CreaOne\\app.exe" 的启动参数',
      '检查 "C:\\Program Files\\OtherApp\\app.exe" 的启动参数',
    ).ok,
    false,
  );
  assert.equal(
    validatePolishedOutput(
      '查看 D:\\My Workspace\\demo file.ts 是否存在',
      '查看 D:\\My Workspace\\other file.ts 是否存在',
    ).ok,
    false,
  );
  // P2-2 回归：只读审查→修复问题硬拦截、普通 UI 优化追加提交硬拦截、询问草稿→修复动作标 requiresConfirmation
  assert.equal(
    validatePolishedOutput('仅审查，不要修改代码。', '审查并修复问题。').ok,
    false,
  );
  assert.equal(
    validatePolishedOutput('把按钮间距调得更舒服一点', '优化按钮间距并提交代码。').ok,
    false,
  );
  assert.equal(
    validatePolishedOutput('把按钮间距调得更舒服一点', '优化按钮间距并执行 git commit。').ok,
    false,
  );
  const scopeRisk = validatePolishedOutput(
    '帮我看看超时逻辑有没有问题',
    '请检查超时逻辑并修复潜在问题。',
  );
  assert.equal(scopeRisk.ok, true);
  assert.equal(scopeRisk.requiresConfirmation, true);
  assert.ok(scopeRisk.confirmationReason);
  // 复审 3 场景回归：英文高危追加、建议变实施、删除禁止约束
  assert.equal(
    validatePolishedOutput(
      'Improve button spacing and visual alignment in the modal.',
      'Improve button spacing and visual alignment in the modal, and commit the changes.',
    ).ok,
    false,
  );
  assert.equal(
    validatePolishedOutput(
      'Improve button spacing and visual alignment in the modal.',
      'Improve button spacing and visual alignment in the modal, and publish a new release.',
    ).ok,
    false,
  );
  assert.equal(
    validatePolishedOutput('仅审查，给出修复建议', '审查并修复问题').ok,
    false,
  );
  assert.equal(
    validatePolishedOutput('仅审查，给出修复建议', '仅审查，并修复问题').ok,
    false,
  );
  const suggestToFix = validatePolishedOutput(
    'Review the logic and suggest a fix.',
    'Review the logic and fix it.',
  );
  assert.ok(suggestToFix.ok === false || suggestToFix.requiresConfirmation === true);
  assert.equal(
    validatePolishedOutput('禁止提交和推送', '禁止推送').ok,
    false,
  );
  assert.equal(
    validatePolishedOutput('检查代码，不要修改文件', '请检查代码。').ok,
    false,
  );
  // 受限/审查/建议草稿的合法改写统一走对比确认（不自动替换，也不硬拦截）
  const safeReview = validatePolishedOutput('仅审查，给出修复建议', '请仅进行代码审查并给出修复建议，不要修改代码。');
  assert.equal(safeReview.ok, true);
  assert.equal(safeReview.requiresConfirmation, true);
  const safeNoModify = validatePolishedOutput('检查代码，不要修改文件', '请检查代码，不要修改任何文件。');
  assert.equal(safeNoModify.ok, true);
  assert.equal(safeNoModify.requiresConfirmation, true);
  // 未命中硬拦截具体短语但新增高危词根时，必须走对比确认（不自动替换）
  const vagueRisk = validatePolishedOutput(
    '请整理一下弹窗说明文字',
    '请整理弹窗说明文字，并在完成后考虑 release。',
  );
  assert.equal(vagueRisk.ok, true);
  assert.equal(vagueRisk.requiresConfirmation, true);
  // 明确的编辑润色不误触发对比确认
  assert.equal(
    validatePolishedOutput('把按钮间距调得更舒服一点', '请优化按钮间距，使布局更协调。').requiresConfirmation,
    undefined,
  );
  // 长度过度删减
  const longOrig = '这是一个比较详细的任务描述，需要检查前端状态机、后端取消信号、SQLite 表隔离以及异常错误码映射等多个环节是否正确实现。';
  assert.equal(validatePolishedOutput(longOrig, '检查实现。').ok, false);
});

test('绑定型回退确认：不单独信任布尔值，切换供应商/模型/变更 baseUrl 后必须重新确认', async () => {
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

    // 1. 仅传 confirmSessionFallback=true 必须拒绝，返回 confirm_fallback 与绑定信息
    const rBoolOnly = resolvePolishModel({
      sessionId: 'sess-1',
      harnessId: 'creaone-native',
      providerId: mainProvider.id,
      modelId: 'gpt-5',
      modelSource: 'native',
      confirmSessionFallback: true,
    }, env.store, env.sharedModels);
    assert.equal(rBoolOnly.kind, 'confirm_fallback');
    assert.equal(rBoolOnly.candidate.providerId, mainProvider.id);
    assert.equal(rBoolOnly.candidate.modelId, 'gpt-5');
    assert.ok(rBoolOnly.candidate.connectionRevision);
    assert.ok(rBoolOnly.candidate.confirmationKey);

    const validConfirm = {
      providerId: rBoolOnly.candidate.providerId,
      modelId: rBoolOnly.candidate.modelId,
      connectionRevision: rBoolOnly.candidate.connectionRevision,
      confirmationKey: rBoolOnly.candidate.confirmationKey,
    };

    // 2. 携带完整匹配确认对象 → 放行
    const rOk = resolvePolishModel({
      sessionId: 'sess-1',
      harnessId: 'creaone-native',
      providerId: mainProvider.id,
      modelId: 'gpt-5',
      modelSource: 'native',
      confirmedFallback: validConfirm,
    }, env.store, env.sharedModels);
    assert.equal(rOk.kind, 'ready');
    assert.equal(rOk.route, 'session_fallback');

    // 3. 同会话切换模型 → 旧确认失效，必须重新确认
    const rModelChanged = resolvePolishModel({
      sessionId: 'sess-1',
      harnessId: 'creaone-native',
      providerId: mainProvider.id,
      modelId: 'o3-mini',
      modelSource: 'native',
      confirmedFallback: validConfirm,
    }, env.store, env.sharedModels);
    assert.equal(rModelChanged.kind, 'confirm_fallback');

    // 4. 换到另一个会话 → 旧确认失效
    const rSessionChanged = resolvePolishModel({
      sessionId: 'sess-2',
      harnessId: 'creaone-native',
      providerId: mainProvider.id,
      modelId: 'gpt-5',
      modelSource: 'native',
      confirmedFallback: validConfirm,
    }, env.store, env.sharedModels);
    assert.equal(rSessionChanged.kind, 'confirm_fallback');

    // 5. 更换同一供应商 API Key（baseUrl/协议均未变）→ connectionRevision 必变，旧确认失效（P2-3）
    const beforeKeyRotate = resolvePolishModel({
      sessionId: 'sess-1',
      harnessId: 'creaone-native',
      providerId: mainProvider.id,
      modelId: 'gpt-5',
      modelSource: 'native',
      confirmedFallback: validConfirm,
    }, env.store, env.sharedModels, env.host);
    assert.equal(beforeKeyRotate.kind, 'confirm_fallback');
    const confirmWithHost = {
      providerId: beforeKeyRotate.candidate.providerId,
      modelId: beforeKeyRotate.candidate.modelId,
      connectionRevision: beforeKeyRotate.candidate.connectionRevision,
      confirmationKey: beforeKeyRotate.candidate.confirmationKey,
    };
    assert.equal(resolvePolishModel({
      sessionId: 'sess-1',
      harnessId: 'creaone-native',
      providerId: mainProvider.id,
      modelId: 'gpt-5',
      modelSource: 'native',
      confirmedFallback: confirmWithHost,
    }, env.store, env.sharedModels, env.host).kind, 'ready');

    env.store.saveProvider({
      id: mainProvider.id,
      name: 'Main OpenAI',
      apiType: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      models: ['gpt-5', 'o3-mini'],
      apiKey: 'sk-main-rotated-key-999999',
      isDefault: true,
      isUtility: false,
    }, env.host);
    const rKeyRotated = resolvePolishModel({
      sessionId: 'sess-1',
      harnessId: 'creaone-native',
      providerId: mainProvider.id,
      modelId: 'gpt-5',
      modelSource: 'native',
      confirmedFallback: confirmWithHost,
    }, env.store, env.sharedModels, env.host);
    assert.equal(rKeyRotated.kind, 'confirm_fallback');
    assert.notEqual(rKeyRotated.candidate.connectionRevision, confirmWithHost.connectionRevision);

    // 6. 修改供应商 baseUrl（connectionRevision 变化）→ 旧确认失效
    env.store.saveProvider({
      id: mainProvider.id,
      name: 'Main OpenAI',
      apiType: 'openai',
      baseUrl: 'https://proxy.example.com/v1',
      models: ['gpt-5', 'o3-mini'],
      apiKey: 'sk-main-rotated-key-999999',
      isDefault: true,
      isUtility: false,
    }, env.host);
    const rRevChanged = resolvePolishModel({
      sessionId: 'sess-1',
      harnessId: 'creaone-native',
      providerId: mainProvider.id,
      modelId: 'gpt-5',
      modelSource: 'native',
      confirmedFallback: confirmWithHost,
    }, env.store, env.sharedModels, env.host);
    assert.equal(rRevChanged.kind, 'confirm_fallback');
    assert.notEqual(rRevChanged.candidate.connectionRevision, confirmWithHost.connectionRevision);

    // 6. 外部引擎共享模型：反解 connectionId 与 connectionRevision
    const rShared = resolvePolishModel({
      sessionId: 'sess-1',
      harnessId: 'codex',
      providerId: `automatic:codex:${mainProvider.id}`,
      modelId: 'gpt-5',
      modelSource: 'creaone',
    }, env.store, env.sharedModels);
    assert.equal(rShared.kind, 'confirm_fallback');
    assert.equal(rShared.candidate.connectionId, `automatic:codex:${mainProvider.id}`);

    // 7. 外部引擎原生模型 + 无辅助模型 + 已有 CreaOne 默认直连供应商 → confirm_fallback（不静默调用，不启动外部 CLI）
    const rNativeFallback = resolvePolishModel({
      sessionId: 'sess-ext-native',
      harnessId: 'claude-code',
      modelSource: 'default',
      confirmSessionFallback: true,
    }, env.store, env.sharedModels, env.host);
    assert.equal(rNativeFallback.kind, 'confirm_fallback');
    assert.equal(rNativeFallback.candidate.providerId, mainProvider.id);
    assert.equal(rNativeFallback.candidate.modelId, 'gpt-5');

    const rNativeConfirmed = resolvePolishModel({
      sessionId: 'sess-ext-native',
      harnessId: 'claude-code',
      modelSource: 'default',
      confirmedFallback: {
        providerId: rNativeFallback.candidate.providerId,
        modelId: rNativeFallback.candidate.modelId,
        connectionRevision: rNativeFallback.candidate.connectionRevision,
        confirmationKey: rNativeFallback.candidate.confirmationKey,
      },
    }, env.store, env.sharedModels, env.host);
    assert.equal(rNativeConfirmed.kind, 'ready');
    assert.equal(rNativeConfirmed.route, 'session_fallback');

    // 7b. 完全没有任何 CreaOne 直连供应商时，外部原生模型才 blocked
    const emptyEnv = await createTempEnv();
    try {
      const rBlocked = resolvePolishModel({
        harnessId: 'claude-code',
        modelSource: 'default',
      }, emptyEnv.store, emptyEnv.sharedModels, emptyEnv.host);
      assert.equal(rBlocked.kind, 'blocked');
    } finally {
      await emptyEnv.cleanup();
    }

    // 8. 配置辅助小模型后直接走 utility
    const utilityProvider = env.store.saveProvider({
      name: 'Fast Utility',
      apiType: 'openai-compatible',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      models: ['qwen-turbo'],
      apiKey: 'sk-util-secret-999',
      isDefault: false,
      isUtility: false,
    }, env.host);
    env.store.saveUtilityModelSelection({ providerId: utilityProvider.id, modelId: 'qwen-turbo' });
    const rUtil = resolvePolishModel({
      harnessId: 'claude-code',
      modelSource: 'default',
    }, env.store, env.sharedModels);
    assert.equal(rUtil.kind, 'ready');
    assert.equal(rUtil.route, 'utility');
    assert.equal(rUtil.selection.provider.id, utilityProvider.id);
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

test('按需项目上下文与草稿凭据拦截：纯文案不扫盘、含明显密钥直接拒绝且不写用量', async () => {
  assert.equal(shouldIncludeProjectContext('帮我把这段英文文案改得更自然一点', []), false);
  assert.equal(shouldIncludeProjectContext('检查下 src/runtime/models.ts 里的超时逻辑', []), true);
  assert.ok(detectObviousDraftCredentials('我的 key 是 sk-proj1234567890abcdefghij 请帮我排查'));
  assert.ok(detectObviousDraftCredentials('-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----'));
  assert.equal(detectObviousDraftCredentials('请从 process.env.OPENAI_API_KEY 或 $API_KEY 读取配置'), null);

  const env = await createTempEnv();
  try {
    const ws = env.store.createWorkspace({ name: 'CreaOne Test', kind: 'coding', rootPath: env.dir });
    const sess = env.store.createSession({ workspaceId: ws.id, scene: 'coding', title: 'Test' });
    const utilityProvider = env.store.saveProvider({
      name: 'Utility DS',
      apiType: 'openai-compatible',
      baseUrl: 'https://api.deepseek.com/v1',
      models: ['deepseek-chat'],
      apiKey: 'sk-super-secret-value',
      isDefault: false,
    }, env.host);
    env.store.saveUtilityModelSelection({ providerId: utilityProvider.id, modelId: 'deepseek-chat' });

    let overviewCalls = 0;
    let streamCalls = 0;

    // 1. 明显凭据草稿 → 40001 draft_contains_credentials，不调用模型、不写用量日志
    await assert.rejects(
      () => polishPrompt(
        {
          store: env.store,
          host: env.host,
          models: env.models,
          sharedModels: env.sharedModels,
          getProjectOverviewImpl: async () => { overviewCalls += 1; return { stack: ['Node.js'], structure: ['src'] }; },
          streamTextImpl: () => { streamCalls += 1; return makeFakeStreamResult(); },
        },
        {
          draft: '帮我查一下为什么 sk-proj1234567890abcdefghij 报错了',
          sessionId: sess.id,
          workspaceId: ws.id,
          attachments: [],
          files: [],
        },
        new AbortController().signal,
      ),
      (err) => err instanceof ApiError && err.code === 40001 && err.reason === 'draft_contains_credentials',
    );
    assert.equal(streamCalls, 0);
    assert.equal(overviewCalls, 0);
    assert.equal(env.store.utilityUsageSummary().totalCount, 0);

    // 2. 纯英文文案草稿 → 不触发 getProjectOverview 扫盘
    const resCopy = await polishPrompt(
      {
        store: env.store,
        host: env.host,
        models: env.models,
        sharedModels: env.sharedModels,
        getProjectOverviewImpl: async () => { overviewCalls += 1; return { stack: ['Node.js'], structure: ['src'] }; },
        streamTextImpl: () => makeFakeStreamResult({
          parts: [
            { type: 'text-delta', text: 'Please rewrite this English copy to sound more concise and natural.' },
            { type: 'finish', finishReason: 'stop' },
          ],
          usage: { inputTokens: 120, outputTokens: 16 },
          providerMetadata: { deepseek: { promptCacheHitTokens: 64 } },
        }),
      },
      {
        draft: '帮我写英文文案，让语气更简洁自然一些',
        sessionId: sess.id,
        workspaceId: ws.id,
        attachments: [],
        files: [],
      },
      new AbortController().signal,
    );
    assert.equal(overviewCalls, 0);
    assert.equal(resCopy.usage.usageCompleteness, 'complete');
    assert.equal(resCopy.usage.cachedInputTokens, 64);

    // 3. 技术排查草稿 → 按需触发 getProjectOverview，并隔离主对话统计
    let capturedPayload = '';
    await polishPrompt(
      {
        store: env.store,
        host: env.host,
        models: env.models,
        sharedModels: env.sharedModels,
        getProjectOverviewImpl: async () => { overviewCalls += 1; return { stack: ['Node.js', 'TypeScript'], structure: ['src', 'test'] }; },
        streamTextImpl: (opts) => {
          capturedPayload = opts.messages[0].content;
          return makeFakeStreamResult({
            parts: [
              { type: 'text-delta', text: '请排查连续点击发送导致重复请求的原因。' },
              { type: 'finish', finishReason: 'stop' },
            ],
            usage: { inputTokens: 210, outputTokens: 18 },
            providerMetadata: { deepseek: { promptCacheHitTokens: 128 } },
          });
        },
      },
      {
        draft: '这儿点发送老是重复发两条，帮忙查一下代码原因',
        sessionId: sess.id,
        workspaceId: ws.id,
        attachments: ['bug.png'],
        files: [],
        previousTurn: {
          user: '上次的问题已定位',
          assistant: '<think>内部思考绝不能传出</think>可见回复正文',
        },
      },
      new AbortController().signal,
    );
    assert.equal(overviewCalls, 1);
    assert.ok(!capturedPayload.includes('内部思考绝不能传出'));
    assert.ok(capturedPayload.includes('TypeScript'));
    assert.equal(env.store.historyPage(sess.id).events.length, 0);
    assert.equal(env.store.session(sess.id).stats.totalTokens, 0);
  } finally {
    await env.cleanup();
  }
});

test('用量统计与保留期：无请求不入库、取消/超时记为 null 未知用量（不记成 0）、按期裁剪', async () => {
  const env = await createTempEnv();
  try {
    // 1. 外部原生阻断 40910：未发请求，不写入 utility_usage_logs
    await assert.rejects(
      () => polishPrompt(
        { store: env.store, host: env.host, models: env.models, sharedModels: env.sharedModels },
        { draft: '测试阻断', harnessId: 'claude-code', modelSource: 'default', attachments: [], files: [] },
        new AbortController().signal,
      ),
      (err) => err instanceof ApiError && err.code === 40910 && err.reason === 'polish_utility_required',
    );
    assert.equal(env.store.utilityUsageSummary().totalCount, 0);

    const fastProvider = env.store.saveProvider({
      name: 'Fast',
      apiType: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      models: ['gpt-4o-mini'],
      apiKey: 'sk-test-1234',
      isDefault: true,
    }, env.host);
    env.store.saveUtilityModelSelection({ providerId: fastProvider.id, modelId: 'gpt-4o-mini' });

    // 2. tool-call 断流拦截 42201：已发请求，用量未知（null）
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

    // 3. 超时保护 50401：已发请求，用量保留 null（不记成 0）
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

    // 4. 客户端主动取消：上游 abortSignal 立即触发、仅调用 1 次、用量保留 null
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

    const summary = env.store.utilityUsageSummary();
    assert.equal(summary.totalCount, 3);
    assert.equal(summary.unknownUsageCount, 3);
    assert.equal(summary.byStatus.invalid, 1);
    assert.equal(summary.byStatus.timeout, 1);
    assert.equal(summary.byStatus.aborted, 1);
    for (const row of summary.recent) {
      assert.equal(row.inputTokens, null);
      assert.equal(row.outputTokens, null);
      assert.equal(row.cachedInputTokens, null);
    }

    // 5. 保留期限裁剪（按 maxRows=2 清理最旧 1 条）
    const deleted = env.store.pruneUtilityUsageLogs({ maxRows: 2 });
    assert.equal(deleted, 1);
    assert.equal(env.store.utilityUsageSummary().totalCount, 2);
  } finally {
    await env.cleanup();
  }
});

test('HTTP 路由校验：超长草稿 40001、非法附件名 40001、40911 透传绑定确认候选与用量汇总接口', async () => {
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
    const rEmpty = await fetch(`${base}/composer/polish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ draft: '   ' }),
    });
    assert.equal(rEmpty.status, 400);
    assert.equal((await rEmpty.json()).reason, 'invalid_draft');

    const rLong = await fetch(`${base}/composer/polish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ draft: 'a'.repeat(PROMPT_POLISH_MAX_DRAFT_CHARS + 10) }),
    });
    assert.equal(rLong.status, 400);
    assert.equal((await rLong.json()).reason, 'draft_too_long');

    const rAtt = await fetch(`${base}/composer/polish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ draft: '你好', attachments: ['../secret.env'] }),
    });
    assert.equal(rAtt.status, 400);
    assert.equal((await rAtt.json()).code, 40001);

    const rSummary = await fetch(`${base}/utility-usage/summary?kind=prompt_polish&limit=10`);
    assert.equal(rSummary.status, 200);
    const summaryJson = await rSummary.json();
    assert.equal(summaryJson.code, 0);
    assert.equal(summaryJson.data.totalCount, 0);
    assert.equal(summaryJson.data.unknownUsageCount, 0);
    assert.equal(summaryJson.data.partialUsageCount, 0);

    // 仅传 confirmSessionFallback=true 仍返回 40911 且携带完整绑定字段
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
        confirmSessionFallback: true,
      }),
    });
    assert.equal(rConfirm.status, 409);
    const confirmJson = await rConfirm.json();
    assert.equal(confirmJson.code, 40911);
    assert.equal(confirmJson.reason, 'polish_fallback_confirmation');
    assert.equal(confirmJson.data.candidate.providerId, directProvider.id);
    assert.equal(confirmJson.data.candidate.providerName, 'Direct OpenAI');
    assert.equal(confirmJson.data.candidate.modelId, 'gpt-5');
    assert.equal(typeof confirmJson.data.candidate.connectionRevision, 'string');
    assert.equal(typeof confirmJson.data.candidate.confirmationKey, 'string');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await env.cleanup();
  }
});

test('P1 回归：手动共享连接按自身地址、协议与认证建连，不兼容组合阻断；P2-3 发请求前二次核验', async () => {
  const env = await createTempEnv();
  try {
    const providerB = env.store.saveProvider({
      name: 'Provider B',
      apiType: 'openai',
      baseUrl: 'https://provider-b.example.com/v1',
      models: ['gpt-5'],
      apiKey: 'sk-provider-b-key-111111',
      isDefault: true,
      isUtility: false,
    }, env.host);

    // 手动共享连接使用地址 A（openai-responses + bearer）
    const connA = env.store.saveAgentModelConnection({
      providerId: providerB.id,
      name: 'Manual Conn A',
      protocol: 'openai-responses',
      baseUrl: 'https://custom-a.example.com/v1',
      authMode: 'bearer',
    });

    const resolvedA = env.sharedModels.resolveDirectProvider(connA.id, 'gpt-5');
    assert.ok(resolvedA);
    assert.equal(resolvedA.transport.baseUrl, 'https://custom-a.example.com/v1');
    assert.equal(resolvedA.transport.protocol, 'openai-responses');
    assert.equal(resolvedA.transport.authMode, 'bearer');

    // 验证 Models.connect 真实使用地址 A（而非关联供应商地址 B）
    const originalConnect = env.models.connect.bind(env.models);
    let capturedSelection = null;
    let capturedUrl = '';
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      capturedUrl = String(url);
      throw new Error('stop_before_network');
    };
    env.models.connect = (sel) => {
      capturedSelection = sel;
      return originalConnect(sel);
    };

    const initial = resolvePolishModel({
      sessionId: 'sess-p1',
      harnessId: 'codex',
      providerId: connA.id,
      modelId: 'gpt-5',
      modelSource: 'creaone',
    }, env.store, env.sharedModels, env.host);
    assert.equal(initial.kind, 'confirm_fallback');
    const confirmA = {
      providerId: initial.candidate.providerId,
      modelId: initial.candidate.modelId,
      connectionId: initial.candidate.connectionId,
      connectionRevision: initial.candidate.connectionRevision,
      confirmationKey: initial.candidate.confirmationKey,
    };

    try {
      await assert.rejects(
        () => polishPrompt(
          { store: env.store, host: env.host, models: env.models, sharedModels: env.sharedModels },
          {
            draft: '请帮忙检查接口请求地址',
            sessionId: 'sess-p1',
            harnessId: 'codex',
            providerId: connA.id,
            modelId: 'gpt-5',
            modelSource: 'creaone',
            confirmedFallback: confirmA,
            attachments: [],
            files: [],
          },
          new AbortController().signal,
        ),
        (err) => err instanceof ApiError && err.code === 50201,
      );
      assert.equal(capturedSelection?.transport?.baseUrl, 'https://custom-a.example.com/v1');
      assert.equal(capturedSelection?.transport?.protocol, 'openai-responses');
      assert.ok(capturedUrl.startsWith('https://custom-a.example.com/v1/responses'), `实际请求 URL 必须命中地址 A: ${capturedUrl}`);
    } finally {
      globalThis.fetch = originalFetch;
      env.models.connect = originalConnect;
    }

    // 不兼容的协议/认证组合（openai-responses + x-api-key）必须明确阻断，不改走地址 B
    const badConn = env.store.saveAgentModelConnection({
      providerId: providerB.id,
      name: 'Incompatible Conn',
      protocol: 'openai-responses',
      baseUrl: 'https://custom-bad.example.com/v1',
      authMode: 'x-api-key',
    });
    assert.equal(env.sharedModels.resolveDirectProvider(badConn.id, 'gpt-5'), null);
    await assert.rejects(
      () => polishPrompt(
        { store: env.store, host: env.host, models: env.models, sharedModels: env.sharedModels },
        {
          draft: '请测试不兼容连接阻断',
          sessionId: 'sess-p1',
          harnessId: 'codex',
          providerId: badConn.id,
          modelId: 'gpt-5',
          modelSource: 'creaone',
          attachments: [],
          files: [],
        },
        new AbortController().signal,
      ),
      (err) => err instanceof ApiError && err.code === 40910 && err.reason === 'polish_utility_required',
    );

    // P2-3：等待请求槽位期间修改同一供应商 API Key，实际发请求前二次核验拦截，streamCalls=0 且不写用量日志
    const beforeCount = env.store.utilityUsageSummary().totalCount;
    let streamCalls = 0;
    const origAcquire = env.models.acquireRequestSlot.bind(env.models);
    env.models.acquireRequestSlot = async (providerId, kind, signal) => {
      const release = await origAcquire(providerId, kind, signal);
      env.store.saveProvider({
        id: providerB.id,
        name: 'Provider B',
        apiType: 'openai',
        baseUrl: 'https://provider-b.example.com/v1',
        models: ['gpt-5'],
        apiKey: 'sk-provider-b-rotated-222222',
        isDefault: true,
        isUtility: false,
      }, env.host);
      return release;
    };
    try {
      await assert.rejects(
        () => polishPrompt(
          {
            store: env.store,
            host: env.host,
            models: env.models,
            sharedModels: env.sharedModels,
            streamTextImpl: () => { streamCalls += 1; return makeFakeStreamResult(); },
          },
          {
            draft: '测试发请求前二次核验',
            sessionId: 'sess-p1',
            harnessId: 'codex',
            providerId: connA.id,
            modelId: 'gpt-5',
            modelSource: 'creaone',
            confirmedFallback: confirmA,
            attachments: [],
            files: [],
          },
          new AbortController().signal,
        ),
        (err) => err instanceof ApiError && err.code === 40911 && err.reason === 'polish_fallback_confirmation',
      );
      assert.equal(streamCalls, 0);
      assert.equal(env.store.utilityUsageSummary().totalCount, beforeCount);
    } finally {
      env.models.acquireRequestSlot = origAcquire;
    }
  } finally {
    await env.cleanup();
  }
});

test('轻量项目概览：2 层白名单目录、64KB 清单上限、忽略工作区外符号链接与个人空间跳过扫盘', async () => {
  clearProjectOverviewCache();
  assert.equal(await getProjectOverview(null), null);
  assert.equal(await getProjectOverview(''), null);

  const dir = await mkdtemp(join(tmpdir(), 'creaone-overview-'));
  const outsideDir = await mkdtemp(join(tmpdir(), 'creaone-outside-'));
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

    // 超大清单（>64KB）被跳过不读取
    clearProjectOverviewCache();
    const bigDir = await mkdtemp(join(tmpdir(), 'creaone-big-manifest-'));
    try {
      await writeFile(join(bigDir, 'package.json'), JSON.stringify({
        dependencies: { react: '^19.0.0' },
        padding: 'x'.repeat(MAX_PROJECT_MANIFEST_BYTES + 1024),
      }));
      const bigOverview = await getProjectOverview(bigDir);
      assert.ok(bigOverview);
      assert.equal(bigOverview.stack.includes('React'), false);
      assert.equal(bigOverview.stack.includes('Node.js'), false);
    } finally {
      await rm(bigDir, { recursive: true, force: true });
    }

    // 指向工作区外的 package.json 符号链接被拒绝（无符号链接权限时跳过该子断言）
    clearProjectOverviewCache();
    const linkDir = await mkdtemp(join(tmpdir(), 'creaone-symlink-'));
    try {
      await writeFile(join(outsideDir, 'package.json'), JSON.stringify({ dependencies: { vue: '^3.0.0' } }));
      let symlinkCreated = false;
      try {
        await symlink(join(outsideDir, 'package.json'), join(linkDir, 'package.json'));
        symlinkCreated = true;
      } catch {
        symlinkCreated = false;
      }
      if (symlinkCreated) {
        const linkOverview = await getProjectOverview(linkDir);
        assert.ok(linkOverview);
        assert.equal(linkOverview.stack.includes('Vue'), false);
        assert.equal(linkOverview.stack.includes('Node.js'), false);
      }
    } finally {
      await rm(linkDir, { recursive: true, force: true });
    }
  } finally {
    clearProjectOverviewCache();
    await rm(dir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  }
});
