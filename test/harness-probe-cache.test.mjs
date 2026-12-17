import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createKeychain } from '../electron/keychain.ts';
import { HarnessRegistry } from '../src/runtime/harnesses/registry.ts';
import { startRuntime } from '../src/runtime/server.ts';
import { Store } from '../src/storage/db.ts';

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
