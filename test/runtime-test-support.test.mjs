import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import {
  runtimeFixtureRequestCounts, startRuntime,
} from './runtime-test-support.mjs';

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('等待测试 fixture 请求超时');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('普通 Runtime 回归只调用注入 fixture，不访问真实模型目录和汇率站点', { timeout: 30_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-runtime-fixture-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const before = runtimeFixtureRequestCounts();
  const originalFetch = globalThis.fetch;
  let externalFetchCalls = 0;
  globalThis.fetch = async () => {
    externalFetchCalls += 1;
    throw new Error('普通 Runtime 测试不得访问真实网络');
  };
  let runtime;
  try {
    runtime = await startRuntime({
      host: createKeychain(),
      home,
      externalHarnesses: [],
      islandBridgePath: null,
    });
    await waitFor(() => {
      const current = runtimeFixtureRequestCounts();
      return current.modelsDevCatalog > before.modelsDevCatalog &&
        current.exchangeRates > before.exchangeRates;
    });
    await runtime.close();
  } finally {
    await runtime?.close();
    globalThis.fetch = originalFetch;
  }
  assert.equal(externalFetchCalls, 0);
  const after = runtimeFixtureRequestCounts();
  assert.equal(after.modelsDevCatalog - before.modelsDevCatalog, 1);
  assert.equal(after.exchangeRates - before.exchangeRates, 1);
});

test('只有生命周期专项测试直接导入正式 Runtime，普通回归统一走 fixture 入口', () => {
  const staticImport = /^\s*import\s+(?:type\s+)?[^;]*?\bfrom\s+['"]([^'"]+)['"]/gmu;
  const dynamicImport = /^\s*(?:const\s+[^=]+=\s*await\s+)?import\s*\(\s*['"]([^'"]+)['"]\s*\)/gmu;
  const runtimeConsumers = readdirSync(new URL('.', import.meta.url))
    .filter(name => name.endsWith('.test.mjs'))
    .filter(name => {
      const source = readFileSync(new URL(name, import.meta.url), 'utf8');
      const specifiers = [
        ...[...source.matchAll(staticImport)].map(match => match[1]),
        ...[...source.matchAll(dynamicImport)].map(match => match[1]),
      ];
      return specifiers.includes('../src/runtime/server.ts');
    });
  assert.deepEqual(runtimeConsumers, ['runtime-cache-lifecycle.test.mjs']);
});
