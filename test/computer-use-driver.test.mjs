import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { NativeHelperDriver } from '../src/integrations/computer-use/native-helper-driver.ts';
import { COMPUTER_USE_PROTOCOL_VERSION } from '../common/computer-use.ts';

const helper = fileURLToPath(new URL('./fixtures/fake-desktop-helper.mjs', import.meta.url));

function driver(t, args = [], options = {}) {
  const events = [];
  const logs = [];
  const instance = new NativeHelperDriver({
    command: process.execPath, args: [helper, ...args],
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' }, hostVersion: 'test',
    onEvent: event => events.push(event), onLog: line => logs.push(line), ...options,
  });
  t.after(async () => { await instance.stop(); });
  return { instance, events, logs };
}

const settle = async (events, type) => {
  for (let i = 0; i < 200 && !events.some(event => event.type === type); i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return events.find(event => event.type === type);
};

test('原生驱动完成版本握手、请求往返并在 stdin 关闭后正常退出', { timeout: 20000 }, async t => {
  const { instance, events } = driver(t, ['--hold-input']);
  const info = await instance.start();
  assert.equal(info.protocolVersion, COMPUTER_USE_PROTOCOL_VERSION);
  assert.equal(info.helperVersion, '0.1.0-test');
  assert.equal(info.driverGeneration, 1);
  assert.equal((await instance.start()).driverGeneration, 1, '运行中复用同一个 helper');
  const echoed = await instance.request('window/verify', { window: { pid: 1 } });
  assert.deepEqual(echoed, { echo: 'window/verify', params: { window: { pid: 1 } } });
  await instance.stop();
  const stopped = await settle(events, 'driver_stopped');
  assert.equal(stopped?.reason, 'shutdown');
  assert.equal(instance.running, false);
});

test('协议版本不一致时拒绝加载并清理子进程', { timeout: 20000 }, async t => {
  const { instance } = driver(t, ['--protocol', '2']);
  await assert.rejects(instance.start(), error => error.desktopCode === 'helper_mismatch');
  assert.equal(instance.running, false);
});

test('helper 崩溃：在途请求按「已写出、结果未知」失败，重新启动递增驱动代次', { timeout: 20000 }, async t => {
  const { instance, events } = driver(t, ['--crash-on', 'window/act']);
  await instance.start();
  await assert.rejects(instance.request('window/act', { window: {} }), error => {
    assert.equal(error.desktopCode, 'driver_unavailable');
    assert.equal(error.written, true, '请求已交给 helper，结果不能当作未发出');
    return true;
  });
  const stopped = await settle(events, 'driver_stopped');
  assert.equal(stopped?.reason, 'crashed');
  const restarted = await instance.start();
  assert.equal(restarted.driverGeneration, 2);
});

test('helper 不回应时按超时失败并标记结果未知', { timeout: 20000 }, async t => {
  const { instance } = driver(t, ['--hang-on', 'window/read']);
  await instance.start();
  await assert.rejects(instance.request('window/read', {}, { timeoutMs: 200 }), error => {
    assert.equal(error.desktopCode, 'timeout');
    assert.equal(error.written, true);
    return true;
  });
});

test('标准输出出现超量非协议内容时按崩溃隔离，不尝试解析', { timeout: 20000 }, async t => {
  const { instance, events } = driver(t, ['--garbage']);
  await assert.rejects(instance.start());
  const stopped = await settle(events, 'driver_stopped');
  assert.ok(stopped, '隔离后必须上报驱动停止');
  assert.equal(instance.running, false);
});

test('stderr 诊断脱敏限长，不回显凭据', { timeout: 20000 }, async t => {
  const { instance, logs } = driver(t, ['--stderr-secret']);
  await instance.start();
  for (let i = 0; i < 100 && !logs.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(logs.length >= 1);
  for (const line of logs) {
    assert.equal(line.includes('abcdefghijklmnop'), false);
    assert.ok(line.length <= 240);
  }
});

test('只允许白名单方法；未运行或启动前的失败标记为未写出', { timeout: 20000 }, async t => {
  const { instance } = driver(t);
  await assert.rejects(instance.request('window/observe', {}), error => error.written === false);
  await assert.rejects(instance.start().then(() => instance.request('shell/exec', { cmd: 'rm -rf /' })),
    error => error.desktopCode === 'invalid_request' && error.written === false);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(instance.request('window/observe', {}, { signal: controller.signal }),
    error => error.desktopCode === 'cancelled' && error.written === false);
});

test('helper 主动上报的事件与通知被校验后转发', { timeout: 20000 }, async t => {
  const { instance, events } = driver(t, ['--event', 'emergency_stop']);
  await instance.start();
  const stop = await settle(events, 'emergency_stop');
  assert.ok(stop);
  assert.equal(typeof stop.driverGeneration, 'number');
});

test('并发 start() 共享同一次握手，且 RPC 错误摘要与超长无换行 stderr 被安全记录', { timeout: 20000 }, async t => {
  const { instance, logs } = driver(t, ['--stderr-no-newline', '--rpc-error-on', 'window/verify']);
  const [first, second] = await Promise.all([instance.start(), instance.start()]);
  assert.equal(first.driverGeneration, 1);
  assert.equal(second.driverGeneration, 1, '并发 start 必须复用同一次握手而不互杀');
  await assert.rejects(instance.request('window/verify', {}), error => error.rpcCode === 4001);
  for (let i = 0; i < 50 && !logs.some(line => line.includes('rpc error code=4001')); i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(logs.some(line => line.includes('rpc error code=4001')), 'RPC 错误应脱敏记录到诊断日志');
  assert.ok(logs.every(line => line.length <= 240), '超长无换行 stderr 也必须受长度上限保护');
});

test('协作取消按实际 RPC ID 发送，仅取消目标请求，超时也通知 helper', async t => {
  const { instance } = driver(t, ['--track-cancel', '--hang-on', 'window/read']);
  await instance.start();
  const controllers = [new AbortController(), new AbortController()];
  const pending = controllers.map(({ signal }) => assert.rejects(
    instance.request('window/read', {}, { signal }), error => error.desktopCode === 'cancelled' && error.written));
  controllers[1].abort();
  const first = await instance.request('window/verify', {});
  assert.equal(first.waiting.length, 2);
  assert.deepEqual(first.cancelled, [first.waiting[1]]);
  controllers[0].abort();
  await Promise.all(pending);
  await assert.rejects(instance.request('window/read', {}, { timeoutMs: 50 }), error => error.desktopCode === 'timeout');
  const last = await instance.request('window/verify', {});
  assert.deepEqual(last.cancelled, [last.waiting[1], last.waiting[0], last.waiting[2]]);
});

if (process.platform === 'win32') {
  test('Windows 原生 helper 的请求取消、正文读取、角色判断与输入守卫', () => {
    const manifest = fileURLToPath(new URL('../native/desktop-helper/windows/Cargo.toml', import.meta.url));
    execFileSync('cargo', ['test', '--locked', '--manifest-path', manifest], { stdio: 'inherit', timeout: 180000 });
  });
}
