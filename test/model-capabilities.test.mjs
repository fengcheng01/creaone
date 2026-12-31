import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MockLanguageModelV3 } from 'ai/test';
import {
  FALLBACK_CONTEXT_WINDOW, inputCapacityForTotalWindow,
  parseDiscoveredModelMetadata, resolveContextWindow,
} from '../common/model-specs.ts';
import { DISCOVERED_CTX_TTL_MS } from '../src/shared/context-window.ts';
import { Models } from '../src/runtime/models.ts';
import { BackgroundSummarizer } from '../src/runtime/background-summary.ts';
import { resolvePolishModel } from '../src/runtime/prompt-polish.ts';
import { SessionTitleService } from '../src/runtime/session-title.ts';
import { Store } from '../src/storage/db.ts';

const host = {
  encrypt: value => `enc:${value}`,
  decrypt: cipher => cipher.replace(/^enc:/u, ''),
};

function withStore(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-specs-')));
  const store = new Store(home);
  t.after(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { home, store };
}

function saveProvider(store, name, models, key = `${name}-key`, id) {
  return store.saveProvider({
    ...(id ? { id } : {}), name, apiType: 'openai-compatible', baseUrl: `https://${name}.example/v1`,
    models, apiKey: key, isDefault: false, isUtility: false,
  }, host);
}

test('规格解析区分总窗口、输入限额、输出限额与理论窗口，并清理矛盾字段', () => {
  const crossField = parseDiscoveredModelMetadata({
    id: 'contradictory',
    context_window: 200_000,
    max_input_tokens: 500_000,
    max_output_tokens: 900_000,
    max_context_window: 100_000,
  });
  assert.equal(crossField.totalContextWindow, 200_000);
  assert.equal(crossField.maxInputTokens, 200_000);
  assert.equal(crossField.maxOutputTokens, 200_000);
  assert.equal(crossField.theoreticalMaxContextWindow, undefined);

  const nested = parseDiscoveredModelMetadata({
    id: 'nested', limits: { context_length: 400_000, max_completion_tokens: 32_000 },
    metadata: { max_input_length: 350_000, extended_context_window: 800_000 },
  });
  assert.deepEqual(nested, {
    totalContextWindow: 400_000, maxInputTokens: 350_000, maxOutputTokens: 32_000,
    theoreticalMaxContextWindow: 800_000,
  });

  const outputOnly = parseDiscoveredModelMetadata({
    id: 'output-only', max_output_tokens: 64_000, max_tokens: 32_000,
  });
  assert.equal(outputOnly.totalContextWindow, undefined);
  assert.equal(outputOnly.maxInputTokens, undefined);
  assert.equal(outputOnly.maxOutputTokens, 64_000);
  const outputOnlyResolution = resolveContextWindow({
    modelId: 'output-only', discovered: outputOnly,
  });
  assert.equal(outputOnlyResolution.tokens, FALLBACK_CONTEXT_WINDOW);
  assert.equal(outputOnlyResolution.source, 'fallback');
  assert.match(outputOnlyResolution.detail, /规格未知 · 临时预算/);

  const inputOnly = resolveContextWindow({
    modelId: 'input-only',
    discovered: { maxInputTokens: 900_000, maxOutputTokens: 128_000 },
  });
  assert.equal(inputOnly.tokens, 900_000);
  assert.equal(inputOnly.budgetMode, 'input');
  assert.equal(inputOnly.effectiveInputLimit, 900_000, '输入限额模式不得再次扣除输出');

  const total = resolveContextWindow({
    modelId: 'total-only',
    discovered: { totalContextWindow: 1_000_000, maxOutputTokens: 262_144 },
  });
  assert.equal(total.budgetMode, 'total');
  assert.equal(total.effectiveInputLimit, 800_000);
  assert.equal(inputCapacityForTotalWindow(1_000_000, 262_144), 800_000);
  assert.equal(inputCapacityForTotalWindow(128_000), 119_808);

  // 手动覆盖的是总上下文窗口，必须真正覆盖接口上报的输入限制。
  const overridden = resolveContextWindow({
    modelId: 'upstream-128k',
    discovered: { totalContextWindow: 128_000, maxInputTokens: 128_000, maxOutputTokens: 16_384 },
    userOverride: 1_000_000,
  });
  assert.equal(overridden.tokens, 1_000_000);
  assert.equal(overridden.totalContextWindow, 1_000_000);
  assert.equal(overridden.maxInputTokens, undefined);
  assert.ok(overridden.effectiveInputLimit > 128_000, '覆盖后后端有效预算不能仍停在旧 128K');
  assert.equal(overridden.effectiveInputLimit, 1_000_000 - 16_384);

  for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1000000', 10_000_001]) {
    const parsed = parseDiscoveredModelMetadata({ id: 'invalid', context_window: invalid, max_context_window: invalid });
    assert.equal(parsed.totalContextWindow, undefined);
    assert.equal(parsed.theoreticalMaxContextWindow, undefined);
  }
});

test('规格优先级为用户覆盖 > 当前连接上报 > 供应商默认 > 精确官方规格 > 保守兜底', () => {
  const base = { modelId: 'minimax-m4', discovered: { totalContextWindow: 2_000_000 } };
  assert.equal(resolveContextWindow({ ...base, userOverride: 3_000_000, providerDefault: 1_500_000 }).source, 'user');
  assert.equal(resolveContextWindow({ ...base, providerDefault: 1_500_000 }).tokens, 2_000_000);
  assert.equal(resolveContextWindow({ modelId: 'minimax-m4', providerDefault: 1_500_000 }).source, 'provider');
  const official = resolveContextWindow({ modelId: 'minimax-m4' });
  assert.equal(official.source, 'official');
  assert.equal(official.tokens, 1_000_000);
  assert.equal(resolveContextWindow({ modelId: 'MiniMax-M4' }).tokens, 1_000_000, '精确型号匹配不区分大小写');
  assert.equal(resolveContextWindow({ modelId: 'minimax-m4.1' }).source, 'fallback', '禁止相似型号模糊推断');
  assert.equal(resolveContextWindow({ modelId: 'group/workbudy' }).tokens, 128_000);
  assert.equal(resolveContextWindow({ modelId: 'auto/coding' }).tokens, 128_000);
  assert.equal(resolveContextWindow({
    modelId: 'deepseek-flash', provider: { name: 'MiniMax', baseUrl: 'https://api.minimax.io/v1' },
  }).tokens, 1_000_000, 'MiniMax 托管第三方型号按其官方规格解析');
  assert.equal(resolveContextWindow({
    modelId: 'deepseek-flash', provider: { name: 'DeepSeek', baseUrl: 'https://api.deepseek.com' },
  }).tokens, 1_048_576, 'DeepSeek 官方 API 的同名型号使用自身规格');
  assert.equal(resolveContextWindow({
    modelId: 'deepseek-flash', provider: { name: 'Custom Gateway', baseUrl: 'https://gateway.example/v1' },
  }).source, 'fallback', '无法确认厂商的中转别名不得冒用官方确定规格');
  const gptMini = resolveContextWindow({ modelId: 'gpt-5.4-mini' });
  assert.equal(gptMini.source, 'official');
  assert.equal(gptMini.tokens, 400_000);
  assert.equal(gptMini.maxInputTokens, 272_000);
  const providerDefault = resolveContextWindow({
    modelId: 'gpt-5.4-mini', providerDefault: 1_000_000,
  });
  assert.equal(providerDefault.source, 'provider');
  assert.ok(providerDefault.effectiveInputLimit > 272_000, '供应商默认高于官方规格，不应被官方输入上限压低');

  // 验证 userMaxInputTokens / userMaxOutputTokens 在 resolveContextWindow 中的最高优先级
  const calibrated = resolveContextWindow({
    modelId: 'custom-deploy-model',
    userOverride: 32_768,
    userMaxInputTokens: 16_000,
    userMaxOutputTokens: 4_096,
  });
  assert.equal(calibrated.tokens, 32_768);
  assert.equal(calibrated.maxInputTokens, 16_000);
  assert.equal(calibrated.maxOutputTokens, 4_096);
  assert.equal(calibrated.effectiveInputLimit, 16_000);

  // 仅覆盖 maxInputTokens（未设总窗口）也必须生效
  const onlyInput = resolveContextWindow({
    modelId: 'custom-deploy-model',
    userMaxInputTokens: 16_000,
  });
  assert.equal(onlyInput.tokens, 128_000);
  assert.equal(onlyInput.maxInputTokens, 16_000);
  assert.equal(onlyInput.effectiveInputLimit, 16_000);

  // 手动锁定 maxOutputTokens 覆盖官方默认值，并同步参与有效输入计算
  const overrideOfficialOutput = resolveContextWindow({
    modelId: 'gpt-5.4-mini',
    userOverride: 32_768,
    userMaxOutputTokens: 4_096,
  });
  assert.equal(overrideOfficialOutput.maxOutputTokens, 4_096);
  assert.equal(overrideOfficialOutput.effectiveInputLimit, 28_672);
});

test('Magpie 真实脱敏样本：路由组、自动路由与理论最大窗口各自按有效声明解析', () => {
  const samples = [
    { id: 'group/workbudy', context_window: 1_000_000 },
    { id: 'group/qwen', context_window: 1_000_000 },
    { id: 'auto/minimax-m3.1-flash', context_window: 1_000_000, routing_context_guaranteed: true },
    { id: 'auto/mimo-v2.6-pro', context_window: 1_048_576, routing_context_guaranteed: true },
    { id: 'codex/gpt-6.3-astra', context_window: 272_000, max_context_window: 872_000, max_output_tokens: 128_000 },
  ];
  const [workbudy, qwen, minimax, mimo, codex] = samples.map(item => {
    const discovered = parseDiscoveredModelMetadata(item);
    return {
      metadata: discovered,
      resolution: resolveContextWindow({ modelId: item.id, discovered }),
    };
  });
  for (const item of [workbudy, qwen]) {
    assert.equal(item.resolution.tokens, 1_000_000);
    assert.equal(item.metadata.routingCapacityConfidence, 'gateway-unverified');
    assert.match(item.resolution.detail, /网关上报，路由容量未独立验证/);
  }
  for (const item of [minimax, mimo]) {
    assert.equal(item.metadata.routingCapacityConfidence, 'verified');
    assert.equal(item.resolution.source, 'discovered');
  }
  assert.equal(minimax.resolution.tokens, 1_000_000);
  assert.equal(mimo.resolution.tokens, 1_048_576);
  assert.equal(codex.resolution.tokens, 272_000);
  assert.equal(codex.resolution.theoreticalMaxContextWindow, 872_000);
  assert.equal(codex.resolution.maxOutputTokens, 128_000);
  assert.equal(codex.resolution.effectiveInputLimit, 272_000 - 54_400);

  const memberMinimum = parseDiscoveredModelMetadata({
    id: 'group/members',
    context_window: 1_000_000,
    members: [
      { context_window: 500_000, failover_eligible: true },
      { context_window: 800_000, enabled: true },
      { context_window: 100_000, failover_eligible: false },
    ],
  });
  assert.equal(memberMinimum.routingCapacityConfidence, 'member-minimum');
  assert.equal(memberMinimum.routingMemberCount, 2);
  assert.equal(memberMinimum.totalContextWindow, undefined);
  assert.equal(memberMinimum.maxInputTokens, 491_808);
  const memberResolution = resolveContextWindow({ modelId: 'group/members', discovered: memberMinimum });
  assert.equal(memberResolution.tokens, 491_808);
  assert.equal(memberResolution.budgetMode, 'input');
  assert.equal(memberResolution.effectiveInputLimit, 491_808);

  const mixedMembers = parseDiscoveredModelMetadata({
    id: 'group/mixed', context_window: 1_000_000,
    members: [
      { context_window: 200_000, max_input_tokens: 64_000 },
      { max_input_tokens: 128_000 },
    ],
  });
  assert.equal(mixedMembers.maxInputTokens, 64_000, '按成员实际输入预算取最小值');
  assert.equal(mixedMembers.routingCapacityConfidence, 'member-minimum');

  const unknownMember = parseDiscoveredModelMetadata({
    id: 'group/partial', context_window: 900_000,
    members: [{ context_window: 1_000_000 }, {}],
  });
  assert.equal(unknownMember.routingCapacityConfidence, 'gateway-unverified',
    '成员容量不完整时不能声称已取得安全最小值');
  assert.equal(unknownMember.maxInputTokens, undefined);
  assert.equal(resolveContextWindow({ modelId: 'group/partial', discovered: unknownMember }).tokens, 900_000);

  const gatewayCeiling = parseDiscoveredModelMetadata({
    id: 'group/capped', context_window: 128_000,
    members: [{ context_window: 1_000_000 }, { context_window: 1_000_000 }],
  });
  assert.equal(gatewayCeiling.routingCapacityConfidence, 'member-minimum');
  assert.ok(gatewayCeiling.maxInputTokens <= 128_000, '网关限制必须作为成员容量的上限');
  assert.equal(gatewayCeiling.maxInputTokens, inputCapacityForTotalWindow(128_000));

  const onlyDisabled = parseDiscoveredModelMetadata({
    id: 'group/empty', context_window: 777_000,
    members: [{ context_window: 100_000, failover_eligible: false }],
  });
  assert.equal(onlyDisabled.totalContextWindow, 777_000);
  assert.equal(onlyDisabled.routingCapacityConfidence, 'gateway-unverified');
});

test('规格缓存按供应商、连接、协议、认证、地址、密钥与连接版本隔离，并遵守 30 天 TTL', t => {
  const { store } = withStore(t);
  const provider = saveProvider(store, 'shared', ['same-name'], 'secret-a');
  const models = new Models(store, host);
  const baseUrl = 'https://gateway.example/v1';
  const metadata = [{ id: 'same-name', metadata: { totalContextWindow: 777_000 } }];
  models.rememberContextWindows(baseUrl, 'openai-compatible', metadata, {
    providerId: provider.id, key: 'secret-a', connectionId: 'connection-a',
    protocol: 'openai-chat-completions', authMode: 'bearer', connectionRevision: 'revision-1',
  });
  const selection = (overrides = {}) => ({
    id: 'same-name', provider,
    transport: {
      baseUrl, protocol: 'openai-chat-completions', authMode: 'bearer',
      connectionId: 'connection-a', connectionRevision: 'revision-1', ...overrides,
    },
  });
  assert.equal(models.resolveContextWindow(selection()).tokens, 777_000);
  assert.equal(models.resolveContextWindow(selection({ connectionId: 'connection-b' })).tokens, 128_000);
  assert.equal(models.resolveContextWindow(selection({ connectionRevision: 'revision-2' })).tokens, 128_000);
  assert.equal(models.resolveContextWindow(selection({ authMode: 'x-api-key' })).tokens, 128_000);
  assert.equal(models.resolveContextWindow(selection({ protocol: 'openai-responses' })).tokens, 128_000);
  assert.equal(models.resolveContextWindow(selection({ baseUrl: 'https://other.example/v1' })).tokens, 128_000);

  const rotated = store.saveProvider({
    id: provider.id, name: 'shared', apiType: 'openai-compatible', baseUrl, models: ['same-name'],
    apiKey: 'secret-b', isDefault: false, isUtility: false,
  }, host);
  assert.equal(models.resolveContextWindow({ ...selection(), provider: rotated }).tokens, 128_000,
    '密钥轮换后不得复用旧连接指纹的规格');

  const stored = store.modelConnectionSpecs();
  const [key] = Object.keys(stored);
  const expired = { ...stored, [key]: { ...stored[key], at: Date.now() - DISCOVERED_CTX_TTL_MS - 1 } };
  store.run("UPDATE app_settings SET value_json=? WHERE key='model_connection_specs_v2'", JSON.stringify(expired));
  assert.equal(models.resolveContextWindow(selection()).tokens, 128_000);
});

test('全局辅助模型精确绑定非首位模型，重排、无关编辑与重启后保持不变', t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-utility-')));
  let store = new Store(home);
  let reopened;
  t.after(() => {
    for (const item of [store, reopened]) {
      try { item?.close(); } catch { /* 已关闭 */ }
    }
    rmSync(home, { recursive: true, force: true });
  });
  const first = saveProvider(store, 'first', ['first-a', 'first-b']);
  const second = saveProvider(store, 'second', ['second-a', 'second-b']);
  store.saveUtilityModelSelection({ providerId: second.id, modelId: 'second-b' });
  const models = new Models(store, host);
  assert.deepEqual(models.utility()?.id, 'second-b');
  assert.equal(models.utility()?.provider.id, second.id);

  // 重排模型、编辑无关供应商、刷新发现都不能改变显式绑定。
  saveProvider(store, 'second', ['second-b', 'second-a'], undefined, second.id);
  saveProvider(store, 'first', ['first-b', 'first-a'], undefined, first.id);
  models.rememberContextWindows('https://second.example/v1', 'openai-compatible', [
    { id: 'second-a', metadata: { totalContextWindow: 900_000 } },
  ], { providerId: second.id });
  assert.equal(models.utility()?.id, 'second-b');
  assert.equal(models.utility()?.provider.id, second.id);

  store.close();
  reopened = new Store(home);
  const reopenedModels = new Models(reopened, host);
  assert.equal(reopenedModels.utility()?.id, 'second-b');
  assert.equal(reopenedModels.utility()?.provider.id, second.id);

  reopened.saveUtilityModelSelection({ providerId: second.id, modelId: 'second-b', connectionId: 'connection-x' });
  const noResolver = reopenedModels.resolveUtility();
  assert.equal(noResolver.availability, 'connection_missing');
  reopenedModels.setSharedUtilityResolver((connectionId, modelId) => connectionId === 'connection-x'
    ? { selection: {
        id: modelId, provider: reopened.provider(second.id),
        transport: {
          baseUrl: 'https://shared.example/v1', protocol: 'openai-chat-completions', authMode: 'bearer',
          connectionId, connectionRevision: 'rev',
        },
      } }
    : { availability: 'connection_missing' });
  assert.equal(reopenedModels.utility()?.transport?.connectionId, 'connection-x');

  saveProvider(reopened, 'second', ['second-a'], undefined, second.id);
  const missingModel = reopenedModels.resolveUtility();
  assert.equal(missingModel.selection, undefined);
  assert.equal(missingModel.availability, 'model_missing');
  reopened.deleteProvider(second.id);
  assert.equal(reopenedModels.resolveUtility().availability, 'provider_missing');
  reopened.saveUtilityModelSelection(null);
  assert.equal(reopenedModels.resolveUtility().availability, 'unconfigured');
});

test('共享连接发现按其自身地址、协议与连接版本写入规格缓存', async t => {
  const { store } = withStore(t);
  let seenAuth = '';
  const server = createServer((request, response) => {
    seenAuth = String(request.headers.authorization ?? '');
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ data: [{ id: 'gateway-model', context_window: 555_000 }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections?.();
  }));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const provider = store.saveProvider({
    name: 'Gateway', apiType: 'openai-compatible', baseUrl: 'https://unused.example/v1',
    models: ['gateway-model'], apiKey: 'gateway-key', isDefault: false, isUtility: false,
  }, host);
  const models = new Models(store, host);
  const identity = {
    providerId: provider.id, connectionId: 'connection-1', connectionRevision: 'revision-1',
    protocol: 'openai-chat-completions', authMode: 'bearer', baseUrl,
  };
  await models.discoverConnection(identity, AbortSignal.timeout(5000));
  assert.equal(seenAuth, 'Bearer gateway-key');
  const providerValue = store.provider(provider.id);
  const selection = revision => ({
    id: 'gateway-model', provider: providerValue,
    transport: {
      baseUrl, protocol: 'openai-chat-completions', authMode: 'bearer',
      connectionId: 'connection-1', connectionRevision: revision,
    },
  });
  assert.equal(models.resolveContextWindow(selection('revision-1')).tokens, 555_000);
  assert.equal(models.resolveContextWindow(selection('revision-2')).tokens, 128_000);
});

test('旧数据库 isUtility 配置幂等迁移到原第一模型的精确选择，并保留密钥与模型列表', t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-migrate-')));
  const stores = [];
  // 先关闭所有 SQLite 连接再清理临时目录，避免 Windows 上 FIFO 钩子触发 EPERM。
  t.after(() => {
    for (const s of stores) {
      try { s.close(); } catch { /* 已关闭 */ }
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const legacy = new Store(home);
  stores.push(legacy);
  const provider = legacy.saveProvider({
    name: '旧辅助', apiType: 'openai-compatible', baseUrl: 'https://legacy.example/v1',
    models: ['legacy-first', 'legacy-second'], apiKey: 'legacy-secret', isDefault: false, isUtility: false,
  }, host);
  // 构造升级前的数据库状态：没有新选择键，只保留旧的 is_utility=1 标记。
  legacy.run("DELETE FROM app_settings WHERE key='utility_model_selection_v1'");
  legacy.run('UPDATE model_providers SET is_utility=1 WHERE id=?', provider.id);
  legacy.close();

  const migrated = new Store(home);
  stores.push(migrated);
  assert.deepEqual(migrated.utilityModelSelection(), { providerId: provider.id, modelId: 'legacy-first' });
  assert.equal(host.decrypt(migrated.provider(provider.id).keyCipher), 'legacy-secret');
  assert.deepEqual(migrated.provider(provider.id).models, ['legacy-first', 'legacy-second']);

  migrated.saveUtilityModelSelection({ providerId: provider.id, modelId: 'legacy-second' });
  migrated.close();
  const reopened = new Store(home);
  stores.push(reopened);
  assert.equal(reopened.utilityModelSelection()?.modelId, 'legacy-second', '迁移不得覆盖已存在的新选择');
  assert.equal(reopened.provider(provider.id).isUtility, false, '旧标记迁移后不再保留激活语义');

  reopened.saveUtilityModelSelection(null);
  reopened.run('UPDATE model_providers SET is_utility=1 WHERE id=?', provider.id);
  saveProvider(reopened, '旧辅助', ['legacy-second', 'legacy-first'], 'legacy-secret', provider.id);
  assert.equal(reopened.utilityModelSelection(), null, '明确取消后编辑重排原供应商不得重新激活旧辅助配置');
});

test('后台摘要连接指纹绑定共享连接、协议、认证与连接版本', () => {
  const summarizer = new BackgroundSummarizer({
    store: {}, models: {}, signal: new AbortController().signal,
  });
  const provider = {
    id: 'p1', name: 'P1', apiType: 'openai-compatible', baseUrl: 'https://provider.example/v1',
    models: ['m1'], reasoningModels: {}, isDefault: false, isUtility: false, keyCipher: 'enc:key',
  };
  const version = transport => summarizer.connectionVersion({ id: 'm1', provider, transport });
  const base = {
    baseUrl: 'https://gateway.example/v1', protocol: 'openai-chat-completions',
    authMode: 'bearer', connectionId: 'connection-a', connectionRevision: 'revision-1',
  };
  const original = version(base);
  assert.notEqual(original, version({ ...base, connectionId: 'connection-b' }));
  assert.notEqual(original, version({ ...base, connectionRevision: 'revision-2' }));
  assert.notEqual(original, version({ ...base, authMode: 'x-api-key' }));
  assert.notEqual(original, version({ ...base, protocol: 'openai-responses' }));
  assert.notEqual(original, version({ ...base, baseUrl: 'https://other.example/v1' }));
  assert.equal(original, version({ ...base }));
});

test('提示词润色与会话标题共用同一精确辅助模型入口，非首位模型不发生回退', async t => {
  const { store } = withStore(t);
  const first = saveProvider(store, 'unrelated', ['unrelated-a']);
  const chosen = saveProvider(store, 'chosen', ['chosen-a', 'chosen-b']);
  store.saveUtilityModelSelection({ providerId: chosen.id, modelId: 'chosen-b' });
  const models = new Models(store, host);
  assert.equal(first.id === chosen.id, false);

  const polish = resolvePolishModel({ harnessId: 'creaone-native', modelSource: 'default' }, store, {}, host, models);
  assert.equal(polish.kind, 'ready');
  assert.equal(polish.route, 'utility');
  assert.equal(polish.selection.id, 'chosen-b');
  assert.equal(polish.selection.provider.id, chosen.id);

  const connected = [];
  const titleModel = new MockLanguageModelV3({
    doGenerate: [{
      content: [{ type: 'text', text: '精确辅助模型标题' }],
      finishReason: { unified: 'stop' }, usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } }, warnings: [],
    }],
  });
  const title = new SessionTitleService({
    store,
    models: {
      select: () => { throw new Error('不得回退到主模型'); },
      utility: () => models.utility(),
      connect: selection => {
        connected.push({ providerId: selection.provider.id, modelId: selection.id });
        return titleModel;
      },
    },
    publish: () => {},
  });
  const session = store.createSession({ workspaceId: 'personal', permissionMode: 'standard' });
  const deterministicSession = store.createSession({ workspaceId: 'personal', permissionMode: 'standard' });
  title.schedule(session.id, {
    prompt: '请基于当前发布的多个模块，分析并验证全局辅助模型路由在迁移后的行为、兼容边界与异常恢复',
  });
  title.schedule(deterministicSession.id, { prompt: '修复登录页按钮遮挡' });
  await title.waitIdle();
  assert.deepEqual(connected, [{ providerId: chosen.id, modelId: 'chosen-b' }]);
  assert.equal(store.session(session.id).title, '精确辅助模型标题');
  assert.match(store.session(deterministicSession.id).title, /修复登录页按钮遮挡/u);

  // 删除所选模型后标题任务使用本地降级，不跨供应商或换用列表首位。
  saveProvider(store, 'chosen', ['chosen-a'], undefined, chosen.id);
  const fallbackSession = store.createSession({ workspaceId: 'personal', permissionMode: 'standard' });
  title.schedule(fallbackSession.id, { prompt: '删除辅助模型后仍应本地生成标题' });
  await title.waitIdle();
  assert.equal(connected.length, 1);
  assert.match(store.session(fallbackSession.id).title, /删除辅助模型后/u);
});
