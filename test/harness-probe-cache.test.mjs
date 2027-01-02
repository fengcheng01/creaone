import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createKeychain } from '../electron/keychain.ts';
import { HarnessRegistry } from '../src/runtime/harnesses/registry.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { Store } from '../src/storage/db.ts';

async function waitUntil(predicate, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await delay(5);
  }
}

const capabilities = {
  canBeMaster: true, canInjectMcp: false, supportsResume: true, supportsApprovals: true,
  supportsStreaming: true, supportsOfficeAndBrowser: false, supportsSteering: false,
};

function harnessInfo(version, checkedAt = new Date().toISOString()) {
  return {
    id: 'fake-agent', name: 'Fake Agent', kind: 'builtin', available: true, authenticated: true, version,
    executablePath: null, configuredPath: '', defaultModel: 'fake-model', reason: null,
    models: [{ id: 'fake-model', label: 'Fake Model' }], capabilities, checkedAt,
  };
}

function fakeAdapter(probe) {
  return {
    id: 'fake-agent', name: 'Fake Agent', kind: 'builtin', capabilities,
    probe,
    run: async () => {},
  };
}

function memoryProbeCache() {
  const records = new Map();
  return {
    records,
    cache: {
      get: id => records.get(id),
      set: (id, record) => records.set(id, record),
      remove: id => records.delete(id),
    },
  };
}

test('引擎探测缓存新鲜时跨实例复用，不重新拉起外部探测', async () => {
  const { records, cache } = memoryProbeCache();
  let calls = 0;
  const first = new HarnessRegistry(
    [fakeAdapter(async () => { calls++; return harnessInfo('1.0.0'); })],
    () => ({}),
    { probeCache: cache },
  );
  assert.equal((await first.list())[0].version, '1.0.0');
  assert.equal(calls, 1);
  assert.ok(records.get('fake-agent')?.fingerprint);

  const second = new HarnessRegistry(
    [fakeAdapter(async () => { calls++; return harnessInfo('2.0.0'); })],
    () => ({}),
    { probeCache: cache },
  );
  assert.equal((await second.list())[0].version, '1.0.0');
  assert.equal((await second.listFresh())[0].version, '1.0.0');
  assert.equal((await second.inspect('fake-agent')).version, '1.0.0');
  assert.equal(calls, 1);
});

test('共享模型连接失效后不会继续复用“已就绪”的探测缓存', async () => {
  const { cache } = memoryProbeCache();
  let calls = 0;
  let ready = true;
  const config = () => ({ sharedConnectionId: 'connection-a', sharedModelId: 'shared-model' });
  const create = () => new HarnessRegistry(
    [fakeAdapter(async () => {
      calls++;
      return { ...harnessInfo('1.0.0'), authenticated: false, reason: '需要登录' };
    })],
    config,
    { probeCache: cache, sharedModelReady: () => ready },
  );
  const first = await create().list();
  assert.equal(first[0].authenticated, true);
  assert.equal(calls, 1);

  ready = false;
  const second = await create().list();
  assert.equal(second[0].authenticated, false);
  assert.equal(second[0].reason, '需要登录');
  assert.equal(calls, 2);
});

test('引擎实时上报的上下文窗口写入探测缓存并在复检后保留', async () => {
  const { records, cache } = memoryProbeCache();
  const first = new HarnessRegistry(
    [fakeAdapter(async () => harnessInfo('1.0.0'))],
    () => ({}),
    { probeCache: cache },
  );
  await first.list();
  first.rememberContextWindow('fake-agent', 'fake-model', 1_000_000);
  first.rememberContextWindow('fake-agent', 'group/routed', 1_000_000);

  assert.deepEqual(
    records.get('fake-agent').info.models.map(model => [model.id, model.contextWindow]),
    [['fake-model', 1_000_000], ['group/routed', 1_000_000]],
  );
  assert.deepEqual(first.modelContextWindow('fake-agent', 'group/routed'), {
    modelId: 'group/routed',
    tokens: 1_000_000,
  });

  const second = new HarnessRegistry(
    [fakeAdapter(async () => harnessInfo('2.0.0'))],
    () => ({}),
    { probeCache: cache },
  );
  const reopened = (await second.list())[0];
  assert.equal(reopened.models.find(model => model.id === 'fake-model').contextWindow, 1_000_000);
  assert.equal(reopened.models.find(model => model.id === 'group/routed').contextWindow, 1_000_000);

  const refreshed = await second.probe('fake-agent', true);
  assert.equal(refreshed.version, '2.0.0');
  assert.equal(refreshed.models.find(model => model.id === 'fake-model').contextWindow, 1_000_000);
  assert.equal(refreshed.models.find(model => model.id === 'group/routed').contextWindow, 1_000_000);
  assert.equal(records.get('fake-agent').info.version, '2.0.0');

  const changedConfig = new HarnessRegistry(
    [fakeAdapter(async () => harnessInfo('3.0.0'))],
    () => ({ defaultModel: 'other-model' }),
    { probeCache: cache },
  );
  const reconfigured = (await changedConfig.list())[0];
  assert.equal(reconfigured.version, '3.0.0');
  assert.equal(reconfigured.models.find(model => model.id === 'fake-model').contextWindow, undefined);
  assert.equal(reconfigured.models.find(model => model.id === 'group/routed'), undefined);
});

test('刷新引擎列表复用新鲜缓存并保留实时上报的上下文窗口', async () => {
  const { records, cache } = memoryProbeCache();
  let calls = 0;
  const registry = new HarnessRegistry(
    [fakeAdapter(async () => {
      calls++;
      return {
        ...harnessInfo('1.0.0'),
        models: [{ id: 'fake-model', label: 'Fake Model', contextWindow: 128_000 }],
      };
    })],
    () => ({}),
    { probeCache: cache },
  );

  assert.equal((await registry.list())[0].models[0].contextWindow, 128_000);
  registry.rememberContextWindow('fake-agent', 'fake-model', 1_000_000);

  const refreshed = await registry.listFresh();
  assert.equal(calls, 1, '缓存新鲜时刷新列表不应重新探测');
  assert.equal(refreshed[0].models.find(model => model.id === 'fake-model').contextWindow, 1_000_000);
  assert.equal(records.get('fake-agent').info.models.find(model => model.id === 'fake-model').contextWindow, 1_000_000);
  assert.equal(records.get('fake-agent').reportedContextWindows['fake-model'], 1_000_000);
  assert.equal(registry.modelContextWindow('fake-agent', 'fake-model').tokens, 1_000_000);

  const explicit = await registry.probe('fake-agent', true);
  assert.equal(calls, 2, '显式重新探测必须发起新一轮探测');
  assert.equal(explicit.models.find(model => model.id === 'fake-model').contextWindow, 1_000_000);

  const reopened = new HarnessRegistry(
    [fakeAdapter(async () => {
      calls++;
      return {
        ...harnessInfo('3.0.0'),
        models: [{ id: 'fake-model', label: 'Fake Model', contextWindow: 128_000 }],
      };
    })],
    () => ({}),
    { probeCache: cache },
  );
  const reopenedRefresh = await reopened.probe('fake-agent', true);
  assert.equal(reopenedRefresh.models.find(model => model.id === 'fake-model').contextWindow, 1_000_000);
  assert.equal(reopened.modelContextWindow('fake-agent', 'fake-model').tokens, 1_000_000);
});

test('连续普通刷新只探测一次，过期刷新共用正在进行的探测', async () => {
  const { records, cache } = memoryProbeCache();
  let calls = 0;
  let pending;
  const registry = new HarnessRegistry(
    [fakeAdapter(async () => {
      calls++;
      return pending ? pending.promise : harnessInfo(`${calls}.0.0`);
    })],
    () => ({}),
    { probeCache: cache },
  );

  assert.equal((await registry.list())[0].version, '1.0.0');
  assert.equal((await registry.listFresh())[0].version, '1.0.0');
  assert.equal((await registry.listFresh())[0].version, '1.0.0');
  assert.equal(calls, 1, '连续普通刷新应复用同一份新鲜缓存');

  records.get('fake-agent').info.checkedAt = new Date(Date.now() - 11 * 60_000).toISOString();
  pending = Promise.withResolvers();
  const duringRecheck = await registry.list();
  assert.equal(duringRecheck[0].version, '1.0.0');
  await waitUntil(() => calls === 2);
  assert.equal(calls, 2, '过期缓存应启动一次后台复检');

  const refreshed = Promise.all([registry.listFresh(), registry.listFresh()]);
  await delay(0);
  assert.equal(calls, 2, '过期刷新应共用正在进行的复检');
  pending.resolve(harnessInfo('2.0.0'));
  assert.deepEqual((await refreshed).map(([info]) => info.version), ['2.0.0', '2.0.0']);

  pending = undefined;
  assert.equal((await registry.probe('fake-agent', true)).version, '3.0.0');
  assert.equal(calls, 3, '显式重新探测可以绕过新鲜缓存');
});

test('升级前缓存里已写回的上下文窗口按实时值迁移，不被首次刷新覆盖', async () => {
  const { records, cache } = memoryProbeCache();
  const first = new HarnessRegistry(
    [fakeAdapter(async () => ({
      ...harnessInfo('1.0.0'),
      models: [{ id: 'fake-model', label: 'Fake Model', contextWindow: 1_000_000 }],
    }))],
    () => ({}),
    { probeCache: cache },
  );
  await first.list();
  delete records.get('fake-agent').reportedContextWindows;

  const reopened = new HarnessRegistry(
    [fakeAdapter(async () => ({
      ...harnessInfo('2.0.0'),
      models: [{ id: 'fake-model', label: 'Fake Model', contextWindow: 128_000 }],
    }))],
    () => ({}),
    { probeCache: cache },
  );
  const refreshed = await reopened.probe('fake-agent', true);
  assert.equal(refreshed.models[0].contextWindow, 1_000_000);
  assert.equal(reopened.modelContextWindow('fake-agent', 'fake-model').tokens, 1_000_000);
  assert.equal(records.get('fake-agent').reportedContextWindows['fake-model'], 1_000_000);
});

test('旧配置的迟到探测不能覆盖新配置确认的上下文窗口', async () => {
  const { records, cache } = memoryProbeCache();
  const oldProbe = Promise.withResolvers();
  let config = { defaultModel: 'old-model' };
  let calls = 0;
  const registry = new HarnessRegistry(
    [fakeAdapter(async () => {
      calls++;
      return calls === 1 ? oldProbe.promise : harnessInfo('2.0.0');
    })],
    () => config,
    { probeCache: cache },
  );

  const stale = registry.probe('fake-agent', true);
  config = { defaultModel: 'new-model' };
  await registry.probe('fake-agent', true);
  registry.rememberContextWindow('fake-agent', 'fake-model', 1_000_000);
  oldProbe.resolve({
    ...harnessInfo('1.0.0'),
    models: [{ id: 'fake-model', label: 'Fake Model', contextWindow: 128_000 }],
  });
  await stale;

  assert.equal(registry.modelContextWindow('fake-agent', 'fake-model').tokens, 1_000_000);
  assert.equal(records.get('fake-agent').info.models.find(model => model.id === 'fake-model').contextWindow, 1_000_000);
});

test('旧探测请求晚回来不能覆盖同配置最新请求的结果', async () => {
  const { records, cache } = memoryProbeCache();
  const firstProbe = Promise.withResolvers();
  const secondProbe = Promise.withResolvers();
  let calls = 0;
  const registry = new HarnessRegistry(
    [fakeAdapter(async () => calls++ === 0 ? firstProbe.promise : secondProbe.promise)],
    () => ({}),
    { probeCache: cache },
  );

  const first = registry.probe('fake-agent', true);
  const second = registry.probe('fake-agent', true);
  secondProbe.resolve({
    ...harnessInfo('2.0.0'),
    models: [{ id: 'fake-model', label: 'Fake Model', contextWindow: 1_000_000 }],
  });
  assert.equal((await second).models[0].contextWindow, 1_000_000);
  firstProbe.resolve({
    ...harnessInfo('1.0.0'),
    models: [{ id: 'fake-model', label: 'Fake Model', contextWindow: 128_000 }],
  });
  assert.equal((await first).version, '2.0.0');

  assert.equal(registry.modelContextWindow('fake-agent', 'fake-model').tokens, 1_000_000);
  assert.equal(records.get('fake-agent').info.models.find(model => model.id === 'fake-model').contextWindow, 1_000_000);
});

test('替换引擎实例后旧实例的迟到探测不能覆盖新实例结果', async () => {
  const { records, cache } = memoryProbeCache();
  const oldProbe = Promise.withResolvers();
  const first = new HarnessRegistry(
    [fakeAdapter(async () => oldProbe.promise)],
    () => ({}),
    { probeCache: cache },
  );

  const stale = first.probe('fake-agent', true);
  first.replace(fakeAdapter(async () => ({
    ...harnessInfo('2.0.0'),
    models: [{ id: 'fake-model', label: 'Fake Model', contextWindow: 1_000_000 }],
  })));
  assert.equal((await first.probe('fake-agent', true)).models[0].contextWindow, 1_000_000);
  oldProbe.resolve({
    ...harnessInfo('1.0.0'),
    models: [{ id: 'fake-model', label: 'Fake Model', contextWindow: 128_000 }],
  });
  assert.equal((await stale).version, '2.0.0');

  assert.equal(first.modelContextWindow('fake-agent', 'fake-model').tokens, 1_000_000);
  assert.equal(records.get('fake-agent').info.models.find(model => model.id === 'fake-model').contextWindow, 1_000_000);
});

test('过期缓存先返回旧结果并在后台复检，复检完成后更新缓存', async () => {
  const { records, cache } = memoryProbeCache();
  const old = harnessInfo('1.0.0', new Date(Date.now() - 11 * 60_000).toISOString());
  const first = new HarnessRegistry([fakeAdapter(async () => old)], () => ({}), { probeCache: cache });
  await first.list();
  records.get('fake-agent').info.checkedAt = old.checkedAt;

  const pending = Promise.withResolvers();
  let calls = 0;
  let settled = false;
  const second = new HarnessRegistry(
    [fakeAdapter(async () => { calls++; return pending.promise; })],
    () => ({}),
    { probeCache: cache },
  );
  const quick = await Promise.race([
    second.list(),
    delay(500).then(() => assert.fail('过期探测不应阻塞列表返回')),
  ]);
  assert.equal(quick[0].version, '1.0.0');
  await waitUntil(() => calls === 1);
  assert.equal(calls, 1);
  pending.promise.then(() => { settled = true; });
  const again = await Promise.race([
    second.list(),
    delay(500).then(() => assert.fail('后台复检期间仍应返回缓存')),
  ]);
  assert.equal(again[0].version, '1.0.0');
  assert.equal(settled, false);

  const waiting = second.listFresh();
  pending.resolve(harnessInfo('2.0.0'));
  await delay(0);
  assert.equal(settled, true);
  assert.equal((await waiting)[0].version, '2.0.0');
  assert.equal(records.get('fake-agent').info.version, '2.0.0');
});

test('配置或可执行文件变化会使持久缓存失效，注销引擎会移除缓存', async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-probe-fingerprint-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = join(home, process.platform === 'win32' ? 'fake.cmd' : 'fake-cli');
  writeFileSync(file, 'v1');
  if (process.platform !== 'win32') chmodSync(file, 0o755);

  const { records, cache } = memoryProbeCache();
  let calls = 0;
  const probe = version => async () => { calls++; return harnessInfo(version); };
  const first = new HarnessRegistry(
    [fakeAdapter(probe('1.0.0'))], () => ({ executablePath: file }), { probeCache: cache },
  );
  assert.equal((await first.list())[0].version, '1.0.0');
  assert.equal(calls, 1);

  writeFileSync(file, 'v1-updated');
  const afterFileChange = new HarnessRegistry(
    [fakeAdapter(probe('2.0.0'))], () => ({ executablePath: file }), { probeCache: cache },
  );
  // 普通 list() 零同步 I/O 先秒回旧缓存，并在后台检测到文件变更后自动重探更新。
  assert.equal((await afterFileChange.list())[0].version, '1.0.0');
  await waitUntil(() => calls === 2);
  assert.equal((await afterFileChange.list())[0].version, '2.0.0');
  assert.equal(calls, 2);

  const afterConfigChange = new HarnessRegistry(
    [fakeAdapter(probe('3.0.0'))], () => ({ executablePath: file, defaultModel: 'other' }), { probeCache: cache },
  );
  assert.equal((await afterConfigChange.list())[0].version, '3.0.0');
  assert.equal(calls, 3);

  afterConfigChange.unregister('fake-agent');
  assert.equal(records.has('fake-agent'), false);
});

test('重启后的引擎列表立即使用持久缓存，过期缓存通过刷新接口补全', { timeout: 20_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-probe-api-')));
  const runtimes = [];
  t.after(async () => {
    await Promise.allSettled(runtimes.map(runtime => runtime.close()));
    rmSync(home, { recursive: true, force: true });
  });
  const request = async (runtime, path) => {
    const res = await fetch(runtime.config.baseUrl + path, {
      headers: { Authorization: 'Bearer ' + runtime.config.token },
      signal: AbortSignal.timeout(10_000),
    });
    return res.json();
  };
  const start = async probe => {
    const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [fakeAdapter(probe)] });
    runtimes.push(runtime);
    return runtime;
  };

  let calls = 0;
  const first = await start(async () => { calls++; return harnessInfo('1.0.0'); });
  const initial = await request(first, '/harnesses');
  assert.equal(initial.data.find(h => h.id === 'fake-agent').version, '1.0.0');
  assert.equal(calls, 1);
  await first.close();

  const fresh = await start(async () => { calls++; return harnessInfo('2.0.0'); });
  const reopened = await request(fresh, '/harnesses');
  assert.equal(reopened.data.find(h => h.id === 'fake-agent').version, '1.0.0');
  const reopenedFresh = await request(fresh, '/harnesses?refresh=1');
  assert.equal(reopenedFresh.data.find(h => h.id === 'fake-agent').version, '1.0.0');
  assert.equal(calls, 1);
  await fresh.close();

  const store = new Store(home);
  try {
    const records = store.harnessProbes();
    records['fake-agent'].info.checkedAt = new Date(Date.now() - 11 * 60_000).toISOString();
    store.saveHarnessProbes(records);
  } finally { store.close(); }

  const pending = Promise.withResolvers();
  let staleCalls = 0;
  let settled = false;
  pending.promise.then(() => { settled = true; });
  const stale = await start(async () => { staleCalls++; return pending.promise; });
  const quick = await request(stale, '/harnesses');
  assert.equal(quick.data.find(h => h.id === 'fake-agent').version, '1.0.0');
  await waitUntil(() => staleCalls === 1);
  assert.equal(staleCalls, 1);
  assert.equal(settled, false);
  const refreshing = request(stale, '/harnesses?refresh=1');
  await delay(20);
  assert.equal(settled, false);
  pending.resolve(harnessInfo('2.0.0'));
  const refreshed = await refreshing;
  assert.equal(refreshed.data.find(h => h.id === 'fake-agent').version, '2.0.0');
  await stale.close();

  const check = new Store(home);
  try {
    assert.equal(check.harnessProbes()['fake-agent'].info.version, '2.0.0');
  } finally { check.close(); }
});
