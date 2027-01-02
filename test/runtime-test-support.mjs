import { dataHome } from '../src/platform/paths.ts';
import { ExchangeRateService } from '../src/runtime/exchange-rate-service.ts';
import { ModelsDevCatalog } from '../src/runtime/models-dev-catalog.ts';
import { startRuntime as startRuntimeWithRealDependencies } from '../src/runtime/server.ts';

export * from '../src/runtime/server.ts';

const modelCatalogFixture = {
  fixture: {
    name: 'CreaOne Test Fixture',
    api: 'https://fixture.invalid/v1',
    models: {
      'fixture-model': {
        id: 'fixture-model',
        name: 'Fixture Model',
        limit: { context: 8_192, output: 1_024 },
        cost: { input: 0, output: 0 },
      },
    },
  },
};
const exchangeRateFixture = {
  base: 'USD',
  date: '2027-01-01',
  rates: { CNY: 7.2 },
};

const fixtureCalls = { modelsDevCatalog: 0, exchangeRates: 0 };

export function runtimeFixtureRequestCounts() {
  return { ...fixtureCalls };
}

export function createRuntimeCacheFixtures(home) {
  const modelsDevCatalog = new ModelsDevCatalog(home, {
    url: 'https://fixture.invalid/models.json',
    fetchFn: async () => {
      fixtureCalls.modelsDevCatalog += 1;
      return Response.json(modelCatalogFixture, { headers: { etag: '"fixture-v1"' } });
    },
  });
  const exchangeRateService = new ExchangeRateService({
    homeDir: home,
    url: 'https://fixture.invalid/rates.json',
    fetchImpl: async () => {
      fixtureCalls.exchangeRates += 1;
      return Response.json(exchangeRateFixture);
    },
  });
  return { modelsDevCatalog, exchangeRateService };
}

/**
 * 普通 Runtime 回归测试入口：只替换外部网络依赖，生命周期、缓存与业务行为保持生产实现。
 * 需要专门验证缓存刷新、TTL、退避或真实服务组合的测试应直接注入可控模拟服务。
 */
export function startRuntime(options) {
  const fixtures = createRuntimeCacheFixtures(options.home ?? dataHome());
  return startRuntimeWithRealDependencies({
    ...options,
    modelsDevCatalog: options.modelsDevCatalog ?? fixtures.modelsDevCatalog,
    exchangeRateService: options.exchangeRateService ?? fixtures.exchangeRateService,
  });
}
