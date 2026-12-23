import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyCliLaunchFailure, cliLaunchFailureReason,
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
