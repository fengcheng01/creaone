import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  attachConvertedCostEstimate,
  buildBidirectionalUsdCnyRates,
  convertSingleAmount,
  roundCostAmount,
} from '../common/model-pricing.ts';
import { ExchangeRateService } from '../src/runtime/exchange-rate-service.ts';
import { createLoadSkillToolSpec } from '../src/runtime/skill-tools.ts';

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('load_skill：支持按需加载、指纹去重、实时资格校验、安全参考文件与符号链接逃逸拦截', async t => {
  const root = tempDir(t, 'creaone-load-skill-');
  const skillDir = join(root, 'skills', 'demo');
  const refDir = join(skillDir, 'references');
  const outsideFile = join(root, 'secret.txt');
  mkdirSync(refDir, { recursive: true });
  const installPath = join(skillDir, 'SKILL.md');
  writeFileSync(installPath, '# Demo Skill\n按需正文', 'utf8');
  writeFileSync(join(refDir, 'guide.md'), '参考说明内容', 'utf8');
  writeFileSync(outsideFile, 'TOP_SECRET', 'utf8');
  try {
    symlinkSync(outsideFile, join(refDir, 'escape.md'));
  } catch {
    // 部分受限环境不允许符号链接时忽略 symlink 用例。
  }

  let skillState = [
    {
      id: 'demo-skill', pluginId: 'demo-plugin', source: 'builtin', scene: 'coding',
      name: '示例技能', description: '用于测试按需加载', installPath,
      contentMd: '# Demo Skill\n按需正文', enabled: true, always: false,
    },
    {
      id: 'disabled-skill', pluginId: null, source: 'local', scene: 'coding',
      name: '禁用技能', description: '已被禁用', installPath: null,
      contentMd: 'DISABLED_BODY', enabled: false, always: false,
    },
    {
      id: 'outside-project', pluginId: null, source: 'project', scene: 'coding',
      name: '越界项目技能', description: '不在当前工作区', installPath: outsideFile,
      contentMd: 'OUTSIDE_BODY', enabled: true, always: false,
    },
  ];
  let pluginEnabled = true;
  const loadedEvents = [];
  const fakeStore = {
    extensions: () => ({
      plugins: [{ id: 'demo-plugin', name: 'Demo', version: '1.0.0', description: '', source: 'builtin', enabled: pluginEnabled, status: 'ready' }],
      skills: skillState,
    }),
  };

  const loadedFingerprints = new Map();
  const loadedSkills = [];
  const spec = createLoadSkillToolSpec({
    store: fakeStore,
    projectRoot: join(root, 'project-a'),
    loadedFingerprints,
    loadedSkills,
    onSkillLoaded: notice => loadedEvents.push(notice),
  });

  // 1. 首次按需加载成功并发布 invoked 事件
  const first = await spec.run({ skill: 'demo-skill', reason: '用户要求按规范重构' });
  assert.equal(first.ok, true);
  assert.equal(first.content, '# Demo Skill\n按需正文');
  assert.equal(loadedEvents.length, 1);
  assert.equal(loadedEvents[0].trigger, 'on_demand');
  assert.equal(loadedEvents[0].status, 'invoked');
  assert.equal(loadedEvents[0].reason, '用户要求按规范重构');

  // 2. 同上下文重复加载相同指纹时去重，不重复返回全文或发布事件
  const dup = await spec.run({ skill: 'demo-skill' });
  assert.equal(dup.ok, true);
  assert.equal(dup.alreadyLoaded, true);
  assert.equal(dup.content, undefined);
  assert.equal(loadedEvents.length, 1);

  // 3. 合法参考文件可读；路径穿越和符号链接逃逸被拒绝
  const refOk = await spec.run({ skill: 'demo-skill', referencePath: 'references/guide.md' });
  assert.equal(refOk.ok, true);
  assert.equal(refOk.content, '参考说明内容');
  const refTraversal = await spec.run({ skill: 'demo-skill', referencePath: '../../secret.txt' });
  assert.equal(refTraversal.ok, false);
  const refSymlink = await spec.run({ skill: 'demo-skill', referencePath: 'references/escape.md' });
  if (refSymlink.ok) assert.fail('符号链接逃逸绝不应被允许');

  // 4. 禁用、插件关闭、项目越界、不存在均明确失败且不发事件
  assert.equal((await spec.run({ skill: 'disabled-skill' })).reason, 'disabled');
  assert.equal((await spec.run({ skill: 'outside-project' })).reason, 'project-scope');
  assert.equal((await spec.run({ skill: 'non-existent' })).reason, 'missing');
  pluginEnabled = false;
  assert.equal((await spec.run({ skill: 'demo-skill' })).reason, 'plugin-disabled');
  assert.equal(loadedEvents.length, 1);

  // 5. 卸载后实时失效
  pluginEnabled = true;
  skillState = [];
  assert.equal((await spec.run({ skill: 'demo-skill' })).reason, 'missing');
});

test('ExchangeRateService：缓存、过期宽限、超期不可用、手动覆盖与多币种定点换算', async t => {
  const home = tempDir(t, 'creaone-fx-');
  let clock = Date.parse('2026-12-30T00:00:00Z');
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({ base: 'USD', date: '2026-12-30', rates: { CNY: 7.25 } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  const service = new ExchangeRateService({ homeDir: home, url: 'https://fx.test/latest', fetchImpl, now: () => clock });
  const autoCfg = { displayCurrency: 'USD', exchangeRateMode: 'auto', manualUsdToCnyRate: null };

  // 初始无缓存不伪造汇率
  assert.equal(service.getStatus(autoCfg).unavailable, true);
  assert.deepEqual(service.getStatus(autoCfg).rates, []);

  // 手动覆盖优先级最高
  const manualStatus = service.getStatus({ displayCurrency: 'CNY', exchangeRateMode: 'manual', manualUsdToCnyRate: 7.1 });
  assert.equal(manualStatus.source, 'manual');
  assert.equal(manualStatus.rates.find(r => r.from === 'USD' && r.to === 'CNY')?.rate, 7.1);

  // 刷新一次写入磁盘缓存
  await service.refresh(true);
  assert.equal(fetchCalls, 1);
  assert.equal(service.getStatus(autoCfg).source, 'live');

  // 新实例重启后读缓存不重新发起网络请求
  const reloaded = new ExchangeRateService({ homeDir: home, url: 'https://fx.test/latest', fetchImpl, now: () => clock + 60_000 });
  assert.equal(reloaded.getStatus(autoCfg).source, 'cached');
  await reloaded.refresh(false);
  assert.equal(fetchCalls, 1);

  // 超过 12h 但在 7 天内标记 stale_cache
  clock += 2 * 24 * 60 * 60 * 1000;
  assert.equal(reloaded.getStatus(autoCfg).source, 'stale_cache');
  assert.equal(reloaded.getStatus(autoCfg).stale, true);

  // 超过 7 天标记 unavailable，绝不伪造实时汇率
  clock += 8 * 24 * 60 * 60 * 1000;
  assert.equal(reloaded.getStatus(autoCfg).source, 'unavailable');
  assert.equal(reloaded.getStatus(autoCfg).unavailable, true);

  // 极小非零金额保留精度不误舍为 0
  assert.ok(roundCostAmount(0.0000004) > 0);
  const rates = buildBidirectionalUsdCnyRates(7.2, { updatedAt: '2026-12-30T00:00:00Z', source: 'manual', effectiveDate: '2026-12-30' });
  assert.equal(convertSingleAmount(1.5, 'CNY', 'CNY', rates)?.rateUsed, undefined); // 原币种一致不重复换算
  const mixed = attachConvertedCostEstimate({
    byCurrency: {
      USD: { currency: 'USD', total: 0.1, inputCost: 0.1, outputCost: 0, cacheReadCost: 0, cacheWriteCost: 0, knownRequests: 1, partialRequests: 0, freeRequests: 0, subscriptionReferenceRequests: 0, sources: ['models_dev'], hasEstimated: true, hasSubscriptionReference: false, incomplete: false },
      CNY: { currency: 'CNY', total: 0.28, inputCost: 0.28, outputCost: 0, cacheReadCost: 0, cacheWriteCost: 0, knownRequests: 1, partialRequests: 0, freeRequests: 0, subscriptionReferenceRequests: 0, sources: ['user'], hasEstimated: false, hasSubscriptionReference: false, incomplete: false },
    },
    unknownRequests: 0, partialRequests: 0, hasEstimated: true, hasSubscriptionReference: false, status: 'estimated',
  }, 'CNY', rates);
  assert.equal(mixed.convertedEstimate?.total, 1); // 0.1 * 7.2 + 0.28 = 1.00，定点缩放零浮点误差
});

test('P1-1 独立复现：ExchangeRateService 连续强制刷新与失败后重试均正确清理 inFlight', async t => {
  const home = tempDir(t, 'creaone-fx-refresh-');
  const queue = [
    () => new Response(JSON.stringify({ base: 'USD', date: '2026-12-30', rates: { CNY: 7.1 } }), { status: 200 }),
    () => new Response(JSON.stringify({ base: 'USD', date: '2026-12-30', rates: { CNY: 7.3 } }), { status: 200 }),
    () => { throw new Error('network down'); },
    () => new Response(JSON.stringify({ base: 'USD', date: '2026-12-30', rates: { CNY: 7.4 } }), { status: 200 }),
  ];
  let calls = 0;
  const service = new ExchangeRateService({
    homeDir: home,
    url: 'https://fx.test/latest',
    fetchImpl: async () => {
      const fn = queue[calls++];
      return fn();
    },
  });
  const cfg = { displayCurrency: 'CNY', exchangeRateMode: 'auto', manualUsdToCnyRate: null };

  await service.refresh(true);
  assert.equal(calls, 1);
  assert.equal(service.getStatus(cfg).rates.find(r => r.from === 'USD' && r.to === 'CNY')?.rate, 7.1);

  await service.refresh(true);
  assert.equal(calls, 2, '第二次强制刷新必须真正发出新的请求');
  assert.equal(service.getStatus(cfg).rates.find(r => r.from === 'USD' && r.to === 'CNY')?.rate, 7.3);

  await service.refresh(true);
  assert.equal(calls, 3);
  assert.ok(service.getStatus(cfg).lastError, '失败后应记录错误信息');

  await service.refresh(true);
  assert.equal(calls, 4, '失败后强制重试必须能发出新请求并恢复');
  assert.equal(service.getStatus(cfg).rates.find(r => r.from === 'USD' && r.to === 'CNY')?.rate, 7.4);
  assert.equal(service.getStatus(cfg).lastError, null);
});

test('P2-1 独立复现：运行中关闭常规插件拒绝 load_skill，且非 ready 的 extraEnabledPluginIds 也被拦截', async t => {
  const root = tempDir(t, 'creaone-live-skill-');
  const installPath = join(root, 'SKILL.md');
  writeFileSync(installPath, '# Live Skill\n正文', 'utf8');
  let regularEnabled = true;
  let extraStatus = 'ready';
  const fakeStore = {
    extensions: () => ({
      plugins: [
        { id: 'regular-plugin', name: 'Regular', version: '1.0.0', description: '', source: 'builtin', enabled: regularEnabled, status: 'ready' },
        { id: 'extra-plugin', name: 'Extra', version: '1.0.0', description: '', source: 'builtin', enabled: false, status: extraStatus },
      ],
      skills: [
        {
          id: 'regular-skill', pluginId: 'regular-plugin', source: 'builtin', scene: 'coding',
          name: '常规技能', description: '常规技能', installPath,
          contentMd: '# Live Skill\n正文', enabled: true, always: false,
        },
        {
          id: 'extra-skill', pluginId: 'extra-plugin', source: 'builtin', scene: 'coding',
          name: '按需工具组技能', description: '按需工具组技能', installPath,
          contentMd: '# Extra Skill\n正文', enabled: true, always: false,
        },
      ],
    }),
  };

  // extraEnabledPluginIds 仅包含显式按需工具组 extra-plugin，不包含常规插件 regular-plugin。
  const spec = createLoadSkillToolSpec({
    store: fakeStore,
    projectRoot: root,
    extraEnabledPluginIds: new Set(['extra-plugin']),
    loadedFingerprints: new Map(),
    loadedSkills: [],
  });

  // 常规插件运行中关闭后立即拒绝
  regularEnabled = false;
  assert.equal((await spec.run({ skill: 'regular-skill' })).reason, 'plugin-disabled');

  // 显式按需工具组在 ready 状态允许加载，但一旦变为 error/非 ready 立即拒绝
  extraStatus = 'error';
  assert.equal((await spec.run({ skill: 'extra-skill' })).reason, 'plugin-disabled');
  extraStatus = 'ready';
  assert.equal((await spec.run({ skill: 'extra-skill' })).ok, true);
});

test('非美元基准响应不能覆盖已有美元汇率', async t => {
  const homeDir = mkdtempSync(join(tmpdir(), 'creaone-rate-base-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  let base = 'USD';
  const service = new ExchangeRateService({
    homeDir, fetchImpl: async () => Response.json({ base, rates: { CNY: base === 'USD' ? 7 : 8 } }),
  });
  await service.refresh();
  base = 'EUR';
  await service.refresh();
  const status = service.getStatus({ exchangeRateMode: 'auto' });
  assert.match(status.lastError, /USD/u);
  assert.equal(status.rates.find(rate => rate.from === 'USD').rate, 7);
});
