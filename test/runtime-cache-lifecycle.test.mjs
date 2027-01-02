import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { ExchangeRateService } from '../src/runtime/exchange-rate-service.ts';
import { ModelsDevCatalog } from '../src/runtime/models-dev-catalog.ts';
import { startRuntime } from '../src/runtime/server.ts';

const modelFixture = {
  fixture: {
    name: 'Fixture Models',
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
const exchangeFixture = { base: 'USD', date: '2027-01-01', rates: { CNY: 7.2 } };

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function tempHome(t, prefix) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function createDelayedServices(home) {
  const modelStarted = deferred();
  const modelBody = deferred();
  const exchangeStarted = deferred();
  const exchangeBody = deferred();
  let modelSignal;
  let exchangeSignal;
  const models = new ModelsDevCatalog(home, {
    url: 'https://fixture.invalid/models.json',
    timeoutMs: 60_000,
    closeGraceMs: 20,
    fetchFn: async (_input, init) => {
      modelSignal = init?.signal;
      modelStarted.resolve();
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => {
          await modelBody.promise;
          return modelFixture;
        },
      };
    },
  });
  const exchange = new ExchangeRateService({
    homeDir: home,
    url: 'https://fixture.invalid/rates.json',
    timeoutMs: 60_000,
    closeGraceMs: 20,
    fetchImpl: async (_input, init) => {
      exchangeSignal = init?.signal;
      exchangeStarted.resolve();
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => {
          await exchangeBody.promise;
          return exchangeFixture;
        },
      };
    },
  });
  return {
    models,
    exchange,
    modelStarted: modelStarted.promise,
    exchangeStarted: exchangeStarted.promise,
    releaseModel: () => modelBody.resolve(),
    releaseExchange: () => exchangeBody.resolve(),
    modelSignal: () => modelSignal,
    exchangeSignal: () => exchangeSignal,
  };
}

test('models.dev 关闭后忽略取消的响应不得重建已删除测试目录', async t => {
  const home = tempHome(t, 'creaone-catalog-close-');
  const started = deferred();
  const body = deferred();
  let signal;
  t.after(async () => {
    body.resolve();
    await new Promise(resolve => setImmediate(resolve));
    rmSync(home, { recursive: true, force: true });
  });
  const catalog = new ModelsDevCatalog(home, {
    url: 'https://fixture.invalid/models.json',
    timeoutMs: 60_000,
    closeGraceMs: 20,
    fetchFn: async (_input, init) => {
      signal = init?.signal;
      started.resolve();
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => {
          await body.promise;
          return modelFixture;
        },
      };
    },
  });
  catalog.warmUp();
  await started.promise;
  const pending = catalog.refresh();
  const firstClose = catalog.close();
  assert.equal(catalog.close(), firstClose, '重复关闭必须复用同一关闭过程');
  await firstClose;
  assert.equal(signal.aborted, true);
  rmSync(home, { recursive: true, force: true });
  body.resolve();
  await pending;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(existsSync(home), false, '迟到模型目录响应不得重建缓存目录');
  assert.equal(catalog.getCatalog(), undefined, '迟到模型目录响应不得更新已关闭服务的内存');
  const callsBefore = catalog.status().refreshing;
  await catalog.refresh({ force: true });
  assert.equal(callsBefore, false);
  assert.equal(existsSync(home), false, '关闭后强制刷新也不得写盘');
});

test('汇率服务关闭时取消等待并丢弃迟到 JSON，重复关闭幂等', async t => {
  const home = tempHome(t, 'creaone-exchange-close-');
  const started = deferred();
  const body = deferred();
  let signal;
  let calls = 0;
  t.after(async () => {
    body.resolve();
    await new Promise(resolve => setImmediate(resolve));
    rmSync(home, { recursive: true, force: true });
  });
  const exchange = new ExchangeRateService({
    homeDir: home,
    url: 'https://fixture.invalid/rates.json',
    timeoutMs: 60_000,
    closeGraceMs: 20,
    fetchImpl: async (_input, init) => {
      calls += 1;
      signal = init?.signal;
      started.resolve();
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => {
          await body.promise;
          return exchangeFixture;
        },
      };
    },
  });
  exchange.warmUp();
  await started.promise;
  const pending = exchange.refresh(true);
  const firstClose = exchange.close();
  assert.equal(exchange.close(), firstClose, '重复关闭必须复用同一关闭过程');
  await firstClose;
  assert.equal(signal.aborted, true);
  rmSync(home, { recursive: true, force: true });
  body.resolve();
  await pending;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(existsSync(home), false, '迟到汇率响应不得重建缓存目录');
  const status = exchange.getStatus({ exchangeRateMode: 'auto' });
  assert.equal(status.source, 'unavailable');
  await exchange.refresh(true);
  assert.equal(calls, 1, '关闭后的强制刷新不得重新请求');
});

test('无视 AbortSignal 的永不返回请求不会让 close 无限等待', async () => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-cache-close-bound-'));
  const release = deferred();
  const delayedFetch = () => release.promise;
  const models = new ModelsDevCatalog(home, {
    fetchFn: delayedFetch,
    timeoutMs: 60_000,
    closeGraceMs: 10,
  });
  const exchange = new ExchangeRateService({
    homeDir: home,
    fetchImpl: delayedFetch,
    timeoutMs: 60_000,
    closeGraceMs: 10,
  });
  models.warmUp();
  exchange.warmUp();
  const started = performance.now();
  const pendingModels = models.refresh();
  const pendingExchange = exchange.refresh(true);
  await Promise.all([models.close(), exchange.close()]);
  assert.ok(performance.now() - started < 250, '关闭等待必须有界');
  rmSync(home, { recursive: true, force: true });
  release.resolve(new Response('{}', { status: 503 }));
  await Promise.all([pendingModels, pendingExchange]);
});

test('Runtime 正常关闭会取消预热并禁止迟到响应在 home 删除后落盘', { timeout: 30_000 }, async t => {
  const home = tempHome(t, 'creaone-runtime-close-');
  const delayed = createDelayedServices(home);
  t.after(async () => {
    delayed.releaseModel();
    delayed.releaseExchange();
    await new Promise(resolve => setImmediate(resolve));
    rmSync(home, { recursive: true, force: true });
  });
  const runtime = await startRuntime({
    host: createKeychain(),
    home,
    externalHarnesses: [],
    islandBridgePath: null,
    modelsDevCatalog: delayed.models,
    exchangeRateService: delayed.exchange,
  });
  await Promise.all([delayed.modelStarted, delayed.exchangeStarted]);
  const pendingModels = delayed.models.refresh();
  const pendingExchange = delayed.exchange.refresh(true);
  const firstClose = runtime.close();
  assert.equal(runtime.close(), firstClose, 'Runtime 重复关闭必须幂等');
  await firstClose;
  assert.equal(delayed.modelSignal().aborted, true);
  assert.equal(delayed.exchangeSignal().aborted, true);
  rmSync(home, { recursive: true, force: true });
  delayed.releaseModel();
  delayed.releaseExchange();
  await Promise.all([pendingModels, pendingExchange]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(existsSync(home), false, 'Runtime 关闭完成后不得重建缓存目录');
  assert.equal(delayed.models.getCatalog(), undefined);
  assert.equal(delayed.exchange.getStatus({ exchangeRateMode: 'auto' }).source, 'unavailable');
});

test('Runtime 启动失败也会关闭模型目录与汇率服务', { timeout: 30_000 }, async t => {
  const home = tempHome(t, 'creaone-runtime-start-failure-');
  let modelCloseCount = 0;
  let exchangeCloseCount = 0;
  const models = {
    warmUp() {
      throw new Error('注入的启动失败');
    },
    close() {
      modelCloseCount += 1;
      return Promise.resolve();
    },
  };
  const exchange = {
    warmUp() {},
    close() {
      exchangeCloseCount += 1;
      return Promise.resolve();
    },
  };
  const startingFailure = startRuntime({
    host: createKeychain(),
    home,
    externalHarnesses: [],
    islandBridgePath: null,
    modelsDevCatalog: models,
    exchangeRateService: exchange,
  }).then(() => null, error => error);
  const startupError = await startingFailure;
  assert.match(startupError.message, /注入的启动失败/u);
  assert.equal(modelCloseCount, 1);
  assert.equal(exchangeCloseCount, 1);
  assert.equal(existsSync(join(home, 'cache')), false, '启动失败不得留下缓存目录');
});
