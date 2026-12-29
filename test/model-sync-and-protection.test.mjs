/**
 * 模型同步差异预览、配置保护、依赖关系检查、隐藏模型与 Magpie 动态路由验收测试。
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseDiscoveredModelMetadata, resolveUnifiedModelSpec } from '../common/model-specs.ts';
import { Models } from '../src/runtime/models.ts';
import { Store } from '../src/storage/db.ts';

const host = {
  encrypt: value => `enc:${value}`,
  decrypt: cipher => cipher.replace(/^enc:/u, ''),
};

function withStore(t) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-sync-')));
  const store = new Store(home);
  t.after(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { home, store };
}

test('同步差异预览与事务写入：保留锁定/自定义名称/隐藏模型/凭据并暴露完整引用依赖', async t => {
  const { store } = withStore(t);
  let remoteModels = [
    { id: 'alpha', context_window: 200_000, max_output_tokens: 16_384, supports_vision: true },
    { id: 'hidden-model', context_window: 64_000 },
    { id: 'brand-new', context_window: 128_000 },
  ];
  let failNext = false;

  const server = createServer((req, res) => {
    if (failNext) {
      res.writeHead(500).end('error');
      return;
    }
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: remoteModels }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const provider = store.saveProvider({
      name: 'MockChannel',
      apiType: 'openai-compatible',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      models: ['alpha', 'legacy-used', 'hidden-model'],
      apiKey: 'sk-keep-me',
      isDefault: true,
      isUtility: false,
    }, host);

    const models = new Models(store, host);

    // 设置手动覆盖、锁定、自定义名称与隐藏状态
    models.updateModelSpec(provider.id, {
      modelId: 'alpha',
      totalContextWindow: 99_000,
      customName: '主力 Alpha',
    });
    models.updateModelSpec(provider.id, { modelId: 'hidden-model', hidden: true });
    models.updateModelPricing(provider.id, {
      modelId: 'alpha',
      currency: 'CNY',
      billingMode: 'payg',
      inputPerMillion: 4,
      outputPerMillion: 12,
      locked: true,
    });

    // 创建对 legacy-used 的依赖：辅助模型 + 会话
    store.saveUtilityModelSelection({ providerId: provider.id, modelId: 'legacy-used' });
    const ws = store.createWorkspace({ name: 'WS', kind: 'personal', rootPath: undefined });
    const sess = store.createSession({ workspaceId: ws.id, scene: 'general', title: '依赖会话' });
    store.setSessionHarness(sess.id, 'creaone-native', 'legacy-used', provider.id, 'creaone');

    // 只读发现失败不覆盖或删除任何配置
    failNext = true;
    await assert.rejects(models.previewProviderSync(provider.id, new AbortController().signal));
    assert.deepEqual(store.provider(provider.id).models, ['alpha', 'legacy-used', 'hidden-model']);
    failNext = false;

    // 正常预览差异
    const preview = await models.previewProviderSync(provider.id, new AbortController().signal);
    assert.equal(preview.added.length, 1);
    assert.equal(preview.added[0].id, 'brand-new');
    assert.equal(preview.unavailable.length, 1);
    assert.equal(preview.unavailable[0].modelId, 'legacy-used');
    const depKinds = new Set(preview.unavailable[0].dependencies.map(d => d.kind));
    assert.ok(depKinds.has('utility'), '必须暴露全局辅助模型依赖');
    assert.ok(depKinds.has('session'), '必须暴露会话依赖');
    assert.equal(preview.hiddenModels.some(h => h.modelId === 'hidden-model' && h.reappeared), true);
    assert.equal(preview.changed.find(c => c.modelId === 'alpha')?.fields.some(f => f.field === 'totalContextWindow' && f.locked), true);

    // 应用同步：新增 brand-new，标记 legacy-used 暂不可用而不删除，隐藏模型不恢复
    models.applyProviderSync(provider.id, {
      addModelIds: ['brand-new'],
      restoreHiddenIds: [],
      markUnavailableIds: ['legacy-used'],
      removeModelIds: [],
      applySpecUpdates: true,
      expectedEpoch: preview.epoch,
      discoveredModels: preview.discoveredModels.map(m => ({ id: m.id, displayName: m.displayName, metadata: m.metadata })),
    });

    const after = store.provider(provider.id);
    assert.equal(after.models.includes('brand-new'), true);
    assert.equal(after.models.includes('legacy-used'), true, '默认不得自动删除被引用模型');
    assert.equal(host.decrypt(after.keyCipher), 'sk-keep-me', '密钥必须保留');
    assert.equal(after.isDefault, true, '默认模型标志必须保留');

    const alphaSpec = models.listUnifiedModelSpecs().items.find(i => i.identity.modelId === 'alpha');
    assert.equal(alphaSpec?.displayName, '主力 Alpha', '自定义名称必须保留');
    assert.equal(alphaSpec?.capabilities.totalContextWindow.value, 99_000, '锁定字段不得被远端覆盖');
    assert.equal(alphaSpec?.pricing.currency, 'CNY', '手动价格必须保留');
    assert.equal(alphaSpec?.pricing.inputPerMillion, 4);

    const legacyState = store.modelLifecycleStates(provider.id)['legacy-used'];
    assert.equal(legacyState?.availability, 'unavailable');

    // 确认重启（重新打开 Store / Models 实例）后保持所有手动设置
    const modelsReloaded = new Models(store, host);
    const alphaReloaded = modelsReloaded.listUnifiedModelSpecs().items.find(i => i.identity.modelId === 'alpha');
    assert.equal(alphaReloaded?.displayName, '主力 Alpha');
    assert.equal(alphaReloaded?.capabilities.totalContextWindow.value, 99_000);
    assert.equal(alphaReloaded?.pricing.currency, 'CNY');

    // P1-2 独立复现：即使直接绕过预览/UI，传入 removeModelIds: ['legacy-used', 'brand-new']，
    // 事务内重查引用后必须拒绝删除被辅助模型/会话引用的 legacy-used，仅删除无引用的 brand-new！
    const blockRes = modelsReloaded.applyProviderSync(provider.id, {
      addModelIds: [],
      restoreHiddenIds: [],
      markUnavailableIds: [],
      removeModelIds: ['legacy-used', 'brand-new'],
      applySpecUpdates: false,
    });
    assert.equal(blockRes.blockedRemovals.length, 1);
    assert.equal(blockRes.blockedRemovals[0].modelId, 'legacy-used');
    assert.ok(blockRes.blockedRemovals[0].dependencies.some(d => d.kind === 'utility'));
    assert.ok(blockRes.blockedRemovals[0].dependencies.some(d => d.kind === 'session'));
    assert.equal(store.provider(provider.id).models.includes('legacy-used'), true, '被引用模型绝不得被删除');
    assert.equal(store.provider(provider.id).models.includes('brand-new'), false, '无引用模型应正常删除');
    assert.equal(store.modelLifecycleStates(provider.id)['legacy-used']?.availability, 'unavailable');

    // 隐藏模型从普通候选列表排除，但已绑定引用不失效
    const candidates = modelsReloaded.listDirectUtilityCandidates().filter(c => c.target.providerId === provider.id);
    assert.equal(candidates.some(c => c.target.modelId === 'hidden-model'), false, '隐藏模型应从普通新选择入口排除');
    assert.equal(candidates.some(c => c.target.modelId === 'legacy-used'), true, '已绑定辅助模型须保留');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('Magpie 动态路由组：成员已知时取最小容量并标记能力差异，成员未知时标记待确认', () => {
  const knownGroup = parseDiscoveredModelMetadata({
    id: 'group/mixed-team',
    context_window: 1_000_000,
    members: [
      { id: 'm1', context_window: 1_000_000, max_output_tokens: 16_384, supports_vision: true, supports_tools: true },
      { id: 'm2', context_window: 128_000, max_output_tokens: 8_192, supports_vision: false, supports_tools: true },
    ],
  });
  assert.equal(knownGroup.routingCapacityConfidence, 'member-minimum');
  assert.equal(knownGroup.totalContextWindow, undefined, '不得将最大理论值作为可用总容量');
  assert.equal(knownGroup.maxInputTokens, 128_000 - 8_192);
  assert.equal(knownGroup.supportsVision, false, '有成员不支持视觉时保守判定不支持');
  assert.equal(knownGroup.supportsTools, true, '全部成员支持工具时判定支持');
  assert.ok(knownGroup.routingMemberCapabilities?.summary?.includes('视觉能力不一致'));

  const unknownGroup = parseDiscoveredModelMetadata({
    id: 'auto/smart',
    context_window: 500_000,
  });
  assert.equal(unknownGroup.routingCapacityConfidence, 'gateway-unverified');
  const spec = resolveUnifiedModelSpec({
    identity: { providerId: 'magpie-router', modelId: 'auto/smart' },
    discovered: unknownGroup,
  });
  assert.equal(spec.vision.support, 'unknown', '动态路由组未验证时不得继承固定型号能力');
});
