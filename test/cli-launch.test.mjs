import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  cachedCliLaunchFailure, classifyCliLaunchFailure, clearCliLaunchFailureCache, cliLaunchFailureReason,
  forgetCliLaunchFailure, rememberCliLaunchFailure,
} from '../src/runtime/harnesses/cli-launch.ts';

test('启动失败统一区分安全拦截、权限、运行环境与超时', () => {
  const security = classifyCliLaunchFailure({ signal: 'SIGKILL', exitCode: null }, 'darwin');
  assert.equal(security?.kind, 'security');
  assert.match(cliLaunchFailureReason(security), /系统安全机制/u);
  assert.doesNotMatch(cliLaunchFailureReason(security), /Node/u);

  const permission = classifyCliLaunchFailure({
    error: Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }),
  });
  assert.equal(permission?.kind, 'permission');
  assert.match(cliLaunchFailureReason(permission), /权限不足/u);

  const environment = classifyCliLaunchFailure({
    error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }),
  });
  assert.equal(environment?.kind, 'environment');
  assert.match(cliLaunchFailureReason(environment), /运行环境/u);

  const timeout = classifyCliLaunchFailure({ timedOut: true, exitCode: null });
  assert.equal(timeout?.kind, 'timeout');
  assert.match(cliLaunchFailureReason(timeout), /超时/u);
});

test('同一入口连续失败时保留尝试次数并递增退避，成功后清零', t => {
  const dir = mkdtempSync(join(tmpdir(), 'creaone-launch-backoff-'));
  const executable = join(dir, 'agent');
  writeFileSync(executable, '1');
  clearCliLaunchFailureCache();
  t.after(() => {
    clearCliLaunchFailureCache();
    rmSync(dir, { recursive: true, force: true });
  });
  const failure = { kind: 'timeout', detail: 'timed out' };
  const first = rememberCliLaunchFailure(executable, failure, 1_000);
  assert.equal(first.attempts, 1);
  assert.equal(first.nextRetryAt, 61_000);

  assert.equal(cachedCliLaunchFailure(executable, 61_001), null);
  const second = rememberCliLaunchFailure(executable, failure, 61_001);
  assert.equal(second.attempts, 2);
  assert.equal(second.nextRetryAt, 361_001);
  assert.equal(cachedCliLaunchFailure(executable, 361_000)?.kind, 'timeout');

  appendFileSync(executable, '2');
  assert.equal(cachedCliLaunchFailure(executable, 361_000), null);
  const changed = rememberCliLaunchFailure(executable, failure, 361_000);
  assert.equal(changed.attempts, 1);

  forgetCliLaunchFailure(executable);
  const explicitRetry = rememberCliLaunchFailure(executable, failure, 362_000);
  assert.equal(explicitRetry.attempts, 1);
});
