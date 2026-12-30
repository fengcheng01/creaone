import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { withFsTimeout } from '../src/platform/process.ts';
import { HarnessRegistry } from '../src/runtime/harnesses/registry.ts';
import { VERSION } from '../src/shared/contract.ts';

test('HarnessRegistry.list() 命中缓存时零同步 I/O 秒回，后台限并发复检且支持超时跳过', async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-reg-async-')));
  try {
    const fakeExe = join(dir, process.platform === 'win32' ? 'fake.cmd' : 'fake');
    writeFileSync(fakeExe, '#!/bin/sh\necho 1.0.0\n', { mode: 0o755 });

    const ids = [
      'claude-code', 'codex', 'pi', 'omp', 'deepseek-harness',
      'opencode', 'mimo-code', 'antigravity', 'qoder', 'qoder-cn', 'zcode',
    ];
    const cache = new Map();
    const configs = new Map();
    let activeAsyncResolves = 0;
    let peakAsyncResolves = 0;
    let probeCount = 0;
    let resolveChecks = 0;

    const adapters = ids.map(id => {
      configs.set(id, { command: id });
      const info = {
        id, name: id, kind: 'builtin', available: true, authenticated: true, nativeAuthenticated: true,
        executablePath: fakeExe, configuredPath: '', defaultModel: 'm1', models: [{ id: 'm1', label: 'm1' }],
        version: '1.0.0', reason: null, checkedAt: new Date().toISOString(),
        capabilities: {
          supportsResume: true, supportsStreaming: true, supportsTools: true,
          supportsImages: false, supportsWriteWorker: false,
        },
      };
      cache.set(id, {
        fingerprint: `stale-fp-${id}`,
        configFingerprint: JSON.stringify([2, VERSION, process.platform, id, { command: id }, false]),
        info,
      });
      return {
        id, name: id, kind: 'builtin',
        capabilities: info.capabilities,
        probe: async () => {
          probeCount += 1;
          await delay(10);
          return { ...info, checkedAt: new Date().toISOString() };
        },
        run: async () => {},
      };
    });

    const registry = new HarnessRegistry(
      adapters,
      id => configs.get(id) ?? {},
      {
        maxProbeConcurrency: 3,
        fsTimeoutMs: 60,
        probeCache: {
          get: id => cache.get(id),
          set: (id, rec) => cache.set(id, rec),
          remove: id => cache.delete(id),
        },
        resolveExecutableAsync: async () => {
          resolveChecks += 1;
          activeAsyncResolves += 1;
          peakAsyncResolves = Math.max(peakAsyncResolves, activeAsyncResolves);
          try {
            await delay(30);
            return fakeExe;
          } finally {
            activeAsyncResolves -= 1;
          }
        },
      },
    );

    // 1. 恢复场景：11 个引擎均有缓存，list() 应立即返回（远低于 11 * 30ms）
    const started = performance.now();
    const list = await registry.list();
    const elapsedMs = performance.now() - started;
    assert.equal(list.length, 11);
    assert.ok(elapsedMs < 30, `list() 应立即返回缓存，实际耗时 ${elapsedMs.toFixed(1)}ms`);

    // 2. 等待后台复检跑完：验证并发上限 <= 3 且确实触发了指纹更新与异步探测
    for (let i = 0; i < 60 && probeCount < 11; i++) await delay(25);
    assert.equal(resolveChecks >= 11, true);
    assert.ok(peakAsyncResolves <= 3, `后台复检并发应 <= 3，实际峰值 ${peakAsyncResolves}`);
    assert.ok(probeCount >= 11, `指纹变化后应后台复检，实际探测次数 ${probeCount}`);

    // 3. 修改配置后 configFingerprint 立即失效（cachedInfo 返回 undefined）
    configs.set('opencode', { command: 'opencode', executablePath: '/nonexistent/path' });
    assert.equal(registry.cachedInfo('opencode'), undefined);

    // 4. 实际启动前 resolveExecutable 仍严格检查路径
    assert.equal(registry.resolveExecutable('opencode', configs.get('opencode')), null);

    await registry.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('withFsTimeout 超时后及时拒绝而不挂起', async () => {
  await assert.rejects(
    () => withFsTimeout(new Promise(() => {}), 30),
    /文件探测超时/u,
  );
});

test('HarnessRegistry.onProbed 仅在后台复检摘要实质变化时触发，仅 checkedAt 变化不重复通知', async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-reg-onprobed-')));
  try {
    const fakeExe = join(dir, process.platform === 'win32' ? 'fake.cmd' : 'fake');
    writeFileSync(fakeExe, '#!/bin/sh\necho 1.0.0\n', { mode: 0o755 });
    const cache = new Map();
    const probedEvents = [];
    const oldCheckedAt = new Date(Date.now() - 60_000).toISOString();

    const baseCapabilities = {
      supportsResume: true, supportsStreaming: true, supportsTools: true,
      supportsImages: false, supportsWriteWorker: false,
    };
    const makeInfo = (id, version, checkedAt = oldCheckedAt) => ({
      id, name: id, kind: 'builtin', available: true, authenticated: true, nativeAuthenticated: true,
      executablePath: fakeExe, configuredPath: '', defaultModel: 'm1', models: [{ id: 'm1', label: 'm1' }],
      version, reason: null, checkedAt, capabilities: baseCapabilities,
    });

    cache.set('unchanged-agent', {
      fingerprint: 'stale-1',
      configFingerprint: JSON.stringify([2, VERSION, process.platform, 'unchanged-agent', { command: 'unchanged-agent' }, false]),
      info: makeInfo('unchanged-agent', '1.0.0'),
    });
    cache.set('changed-agent', {
      fingerprint: 'stale-2',
      configFingerprint: JSON.stringify([2, VERSION, process.platform, 'changed-agent', { command: 'changed-agent' }, false]),
      info: makeInfo('changed-agent', '1.0.0'),
    });

    let doneCount = 0;
    const registry = new HarnessRegistry(
      [
        {
          id: 'unchanged-agent', name: 'unchanged-agent', kind: 'builtin', capabilities: baseCapabilities,
          probe: async () => {
            doneCount += 1;
            return makeInfo('unchanged-agent', '1.0.0', new Date().toISOString());
          },
          run: async () => {},
        },
        {
          id: 'changed-agent', name: 'changed-agent', kind: 'builtin', capabilities: baseCapabilities,
          probe: async () => {
            doneCount += 1;
            return makeInfo('changed-agent', '2.0.0', new Date().toISOString());
          },
          run: async () => {},
        },
      ],
      id => ({ command: id }),
      {
        refreshAfterMs: 1_000,
        probeCache: {
          get: id => cache.get(id),
          set: (id, rec) => cache.set(id, rec),
          remove: id => cache.delete(id),
        },
        resolveExecutableAsync: async () => fakeExe,
        onProbed: info => probedEvents.push({ id: info.id, version: info.version }),
      },
    );

    const list = await registry.list();
    assert.equal(list.length, 2);
    for (let i = 0; i < 60 && doneCount < 2; i++) await delay(20);
    await delay(30);

    assert.equal(doneCount, 2, '两个过期缓存都应触发后台复检');
    assert.deepEqual(probedEvents, [{ id: 'changed-agent', version: '2.0.0' }], '只有摘要实质变化的引擎才触发 onProbed');
    await registry.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
