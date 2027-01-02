import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createKeychain } from '../electron/keychain.ts';
import { listenLoopback } from '../src/platform/loopback.ts';
import { MagpieStatusMonitor } from '../src/runtime/magpie.ts';
import { detectMagpieInstallation } from '../src/runtime/magpie-install.ts';
import { startRuntime } from './runtime-test-support.mjs';

function magpieModel(id) {
  return {
    id,
    displayName: id,
    label: id,
    ownedBy: 'magpie',
    isRoutingGroup: id.startsWith('group/'),
    contextWindow: 128_000,
  };
}

function fakeRegistry() {
  const remembered = [];
  return {
    remembered,
    rememberContextWindows(baseUrl, apiType, models) {
      remembered.push({ baseUrl, apiType, models });
    },
  };
}

test('Magpie 状态缓存新鲜复用、并发合并，过期时立即返回上次结果并后台复检', async () => {
  let now = 1_700_000_000_000;
  const registry = fakeRegistry();
  const firstProbe = Promise.withResolvers();
  const secondProbe = Promise.withResolvers();
  const thirdProbe = Promise.withResolvers();
  const calls = [];
  const monitor = new MagpieStatusMonitor(registry, {
    refreshAfterMs: 30_000,
    now: () => now,
    probe: baseUrl => {
      calls.push(baseUrl);
      return calls.length === 1 ? firstProbe.promise
        : calls.length === 2 ? secondProbe.promise
          : thirdProbe.promise;
    },
  });

  const first = monitor.status();
  const joined = monitor.status();
  assert.equal(calls.length, 1, '首次并发读取应共用同一个在途探测');
  firstProbe.resolve([magpieModel('group/first')]);
  const [initial, initialJoined] = await Promise.all([first, joined]);
  assert.equal(initial.online, true);
  assert.deepEqual(initial.models.map(model => model.id), ['group/first']);
  assert.equal(initial.checkedAt, new Date(now).toISOString());
  assert.equal(initial.stale, false);
  assert.equal(initial.refreshing, false);
  assert.equal(initialJoined.checkedAt, initial.checkedAt);
  assert.equal(registry.remembered.length, 1);

  now += 29_999;
  const cached = await monitor.status();
  assert.equal(calls.length, 1, '缓存期内不应再次访问 Magpie');
  assert.equal(cached.stale, false);
  assert.equal(cached.refreshing, false);
  assert.deepEqual(cached.models.map(model => model.id), ['group/first']);

  now += 2;
  const stale = await Promise.race([
    monitor.status(),
    delay(500).then(() => assert.fail('过期缓存不应阻塞调用方等待后台复检')),
  ]);
  assert.equal(calls.length, 2);
  assert.equal(stale.online, true);
  assert.equal(stale.stale, true);
  assert.equal(stale.refreshing, true);
  assert.deepEqual(stale.models.map(model => model.id), ['group/first']);

  const staleAgain = await monitor.status();
  assert.equal(calls.length, 2, '后台复检期间普通读取仍复用同一路探测');
  assert.equal(staleAgain.stale, true);
  assert.equal(staleAgain.refreshing, true);
  const forcedJoin = monitor.status(true);
  assert.equal(calls.length, 2, '手动强制探测应加入已有在途请求，而不是重复发请求');
  secondProbe.resolve([magpieModel('group/second')]);
  const refreshed = await forcedJoin;
  assert.equal(refreshed.online, true);
  assert.equal(refreshed.stale, false);
  assert.equal(refreshed.refreshing, false);
  assert.deepEqual(refreshed.models.map(model => model.id), ['group/second']);

  const forced = monitor.status(true);
  assert.equal(calls.length, 3, '手动探测必须绕过新鲜缓存');
  thirdProbe.resolve([magpieModel('group/third')]);
  const manuallyRefreshed = await forced;
  assert.deepEqual(manuallyRefreshed.models.map(model => model.id), ['group/third']);
  await monitor.close();
});

test('Magpie 离线结果会缓存，过期后在后台恢复并清除旧错误', async () => {
  let now = 1_700_000_000_000;
  const recovery = Promise.withResolvers();
  let calls = 0;
  const monitor = new MagpieStatusMonitor(fakeRegistry(), {
    refreshAfterMs: 5_000,
    now: () => now,
    probe: () => {
      calls++;
      if (calls === 1) throw new Error('connection refused');
      return recovery.promise;
    },
  });

  const offline = await monitor.status();
  assert.equal(offline.online, false);
  assert.equal(offline.error, 'Magpie 网关不可用');
  assert.deepEqual(offline.models, []);
  assert.equal(offline.stale, false);
  const cachedOffline = await monitor.status();
  assert.equal(calls, 1);
  assert.equal(cachedOffline.online, false);

  now += 5_001;
  const stale = await monitor.status();
  assert.equal(calls, 2);
  assert.equal(stale.online, false);
  assert.equal(stale.stale, true);
  assert.equal(stale.refreshing, true);
  recovery.resolve([magpieModel('group/recovered')]);
  await delay(0);
  const recovered = await monitor.status();
  assert.equal(recovered.online, true);
  assert.equal(recovered.error, null);
  assert.equal(recovered.stale, false);
  assert.equal(recovered.refreshing, false);
  assert.deepEqual(recovered.models.map(model => model.id), ['group/recovered']);
  await monitor.close();
});

test('Magpie 状态接口合并并发请求，手动 refresh=1 等待并更新真实探测结果', { timeout: 20_000 }, async t => {
  const previousUrl = process.env.CREAONE_MAGPIE_URL;
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-magpie-status-')));
  const holdFirst = Promise.withResolvers();
  let requests = 0;
  const gateway = createServer(async (req, res) => {
    if (req.method !== 'GET' || req.url !== '/v1/models' || req.headers.authorization !== 'Bearer magpie') {
      res.writeHead(404).end();
      return;
    }
    requests++;
    if (requests === 1) await holdFirst.promise;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      data: [{ id: `group/round-${requests}`, magpie_label: `第 ${requests} 轮路由`, context_window: 262_144 }],
    }));
  });
  await listenLoopback(gateway);
  process.env.CREAONE_MAGPIE_URL = `http://127.0.0.1:${gateway.address().port}`;
  let runtime;
  t.after(async () => {
    holdFirst.resolve();
    await runtime?.close();
    gateway.closeAllConnections();
    await new Promise(resolve => gateway.close(resolve));
    if (previousUrl === undefined) delete process.env.CREAONE_MAGPIE_URL;
    else process.env.CREAONE_MAGPIE_URL = previousUrl;
    rmSync(home, { recursive: true, force: true });
  });
  runtime = await startRuntime({ host: createKeychain(), home });
  const getStatus = async (refresh = false) => {
    const response = await fetch(runtime.config.baseUrl + '/magpie/status' + (refresh ? '?refresh=1' : ''), {
      headers: { Authorization: 'Bearer ' + runtime.config.token },
      signal: AbortSignal.timeout(10_000),
    });
    const body = await response.json();
    assert.equal(body.code, 0, body.message);
    return body.data;
  };

  const concurrent = Promise.all([getStatus(), getStatus()]);
  const requestDeadline = Date.now() + 5_000;
  while (requests === 0 && Date.now() < requestDeadline) await delay(10);
  assert.equal(requests, 1, '首个状态请求应触发 Magpie 探测');
  await delay(100);
  assert.equal(requests, 1, '两个并发状态请求应只访问一次 Magpie');
  holdFirst.resolve();
  const [left, right] = await concurrent;
  assert.equal(left.online, true);
  assert.equal(right.online, true);
  assert.equal(left.stale, false);
  assert.equal(left.refreshing, false);
  assert.deepEqual(left.models.map(model => model.id), ['group/round-1']);
  assert.equal(right.models[0].contextWindow, 262_144);

  const cached = await getStatus();
  assert.equal(requests, 1, '新鲜缓存不应再次访问 Magpie');
  assert.deepEqual(cached.models.map(model => model.id), ['group/round-1']);

  const forced = await getStatus(true);
  assert.equal(requests, 2, 'refresh=1 必须绕过缓存等待新结果');
  assert.deepEqual(forced.models.map(model => model.id), ['group/round-2']);
  assert.equal(forced.stale, false);
  assert.equal(forced.refreshing, false);
});

test('Magpie 地址变化时缓存和探测请求按地址隔离', async () => {
  const previousUrl = process.env.CREAONE_MAGPIE_URL;
  const firstUrl = 'http://127.0.0.1:4101';
  const secondUrl = 'http://127.0.0.1:4102';
  let calls = 0;
  const monitor = new MagpieStatusMonitor(fakeRegistry(), {
    probe: baseUrl => {
      calls++;
      return Promise.resolve([magpieModel(baseUrl.endsWith(':4101/v1') ? 'group/first-address' : 'group/second-address')]);
    },
  });
  try {
    process.env.CREAONE_MAGPIE_URL = firstUrl;
    const first = await monitor.status();
    assert.equal(first.baseUrl, firstUrl + '/v1');
    assert.deepEqual(first.models.map(model => model.id), ['group/first-address']);

    process.env.CREAONE_MAGPIE_URL = secondUrl;
    const second = await monitor.status();
    assert.equal(calls, 2);
    assert.equal(second.baseUrl, secondUrl + '/v1');
    assert.deepEqual(second.models.map(model => model.id), ['group/second-address']);

    process.env.CREAONE_MAGPIE_URL = firstUrl;
    const firstAgain = await monitor.status();
    assert.equal(calls, 2, '切回原地址应复用该地址自己的新鲜缓存');
    assert.equal(firstAgain.baseUrl, firstUrl + '/v1');
    assert.deepEqual(firstAgain.models.map(model => model.id), ['group/first-address']);
  } finally {
    await monitor.close();
    if (previousUrl === undefined) delete process.env.CREAONE_MAGPIE_URL;
    else process.env.CREAONE_MAGPIE_URL = previousUrl;
  }
});

test('关闭 Magpie 监控器会中止在途探测', async () => {
  let aborted = false;
  const monitor = new MagpieStatusMonitor(fakeRegistry(), {
    probe: (_baseUrl, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        aborted = true;
        reject(new Error('aborted'));
      }, { once: true });
    }),
  });
  const pending = monitor.status();
  await monitor.close();
  const result = await pending;
  assert.equal(aborted, true);
  assert.equal(result.online, false);
});

test('Magpie 安装探测覆盖 macOS 应用包、PATH、Windows 安装目录与未安装场景', t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-magpie-install-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.equal(detectMagpieInstallation({
    platform: 'darwin', home, env: { PATH: '' }, systemApplicationDirs: [], systemBinaryDirs: [],
  }), false);

  mkdirSync(join(home, 'Applications', 'magpie.app'), { recursive: true });
  assert.equal(detectMagpieInstallation({
    platform: 'darwin', home, env: { PATH: '' },
    systemApplicationDirs: [join(home, 'Applications')], systemBinaryDirs: [],
  }), true);

  const pathHome = join(home, 'path-home');
  // Windows 的盘符路径含冒号，无法原样放进模拟 macOS 的冒号分隔 PATH；
  // 该分支由 macOS/Linux 宿主覆盖，Windows 宿主继续验证应用包与安装目录。
  if (process.platform !== 'win32') {
    const bin = join(home, 'bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'magpie'), '#!/bin/sh\n', { mode: 0o755 });
    assert.equal(detectMagpieInstallation({
      platform: 'darwin', home: pathHome, env: { PATH: bin }, systemApplicationDirs: [], systemBinaryDirs: [],
    }), true);
  }

  const local = join(home, 'local-app-data');
  const windowsExe = join(local, 'Programs', 'Magpie', 'Magpie.exe');
  mkdirSync(join(local, 'Programs', 'Magpie'), { recursive: true });
  writeFileSync(windowsExe, 'stub');
  assert.equal(detectMagpieInstallation({
    platform: 'win32', home: pathHome, env: { PATH: '', LOCALAPPDATA: local },
  }), true);
});

test('Magpie 状态区分已安装与显式地址配置，未安装且未配置时保持隐藏依据', async () => {
  const previousUrl = process.env.CREAONE_MAGPIE_URL;
  delete process.env.CREAONE_MAGPIE_URL;
  const monitor = new MagpieStatusMonitor(fakeRegistry(), {
    detectInstalled: () => false,
    probe: () => Promise.resolve([]),
  });
  try {
    const status = await monitor.status();
    assert.equal(status.installed, false);
    assert.equal(status.configured, false);
    assert.equal(status.online, true);
  } finally {
    await monitor.close();
    if (previousUrl === undefined) delete process.env.CREAONE_MAGPIE_URL;
    else process.env.CREAONE_MAGPIE_URL = previousUrl;
  }

  process.env.CREAONE_MAGPIE_URL = 'http://127.0.0.1:4999';
  const configuredMonitor = new MagpieStatusMonitor(fakeRegistry(), {
    detectInstalled: () => false,
    probe: () => Promise.resolve([]),
  });
  try {
    const status = await configuredMonitor.status();
    assert.equal(status.installed, false);
    assert.equal(status.configured, true);
  } finally {
    await configuredMonitor.close();
    if (previousUrl === undefined) delete process.env.CREAONE_MAGPIE_URL;
    else process.env.CREAONE_MAGPIE_URL = previousUrl;
  }
});
