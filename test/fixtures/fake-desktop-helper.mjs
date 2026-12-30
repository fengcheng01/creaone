import { createInterface } from 'node:readline';

/**
 * 测试用的假 helper：按同一套 JSON-RPC 线协议应答，但不接触任何桌面能力。
 * 参数：
 *   --protocol <n>       握手上报的协议版本（默认 1）
 *   --crash-on <method>  收到该方法后直接退出，不回应
 *   --hang-on <method>   收到该方法后不回应
 *   --garbage            启动时向标准输出写入超量非协议内容
 *   --stderr-secret      向 stderr 写入一行像凭据的诊断
 *   --event <type>       握手后上报一个事件
 *   --hold-input         stdin 关闭时向 stderr 记录「已释放输入」再退出
 */
const args = process.argv.slice(2);
const flag = name => {
  const index = args.indexOf('--' + name);
  return index >= 0 ? args[index + 1] : undefined;
};
const has = name => args.includes('--' + name);
const send = message => process.stdout.write(JSON.stringify(message) + '\n');

if (has('garbage')) process.stdout.write('x'.repeat(9 * 1024 * 1024));
if (has('stderr-secret')) {
  process.stderr.write('provider token=abcdefghijklmnop refresh failed; Authorization: Bearer abcdefghijklmnop\n');
}
if (has('stderr-no-newline')) {
  process.stderr.write('A'.repeat(2048));
}

const cancelled = [];
const waiting = [];
const reader = createInterface({ input: process.stdin });
reader.on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const { id, method, params } = message;
  if (has('track-cancel')) {
    if (method === 'session/cancel' && id === undefined) cancelled.push(params.requestId);
    if (method === 'window/read') waiting.push(id);
    if (method === 'window/verify') {
      send({ jsonrpc: '2.0', id, result: { waiting, cancelled } });
      return;
    }
  }
  if (method === undefined || id === undefined) return;
  if (flag('crash-on') === method) process.exit(2);
  if (flag('hang-on') === method) return;
  if (flag('rpc-error-on') === method) {
    send({ jsonrpc: '2.0', id, error: { code: 4001, message: 'mock_refused' } });
    return;
  }
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: Number(flag('protocol') ?? 1), helperVersion: '0.1.0-test', platform: process.platform,
        arch: process.arch, pid: process.pid,
        permissions: { accessibility: true, screenRecording: true, inputObservation: true },
        capabilities: { modes: ['background'], reads: ['table'], vision: false, inputGuard: false },
      },
    });
    if (flag('event')) setTimeout(() => send({ jsonrpc: '2.0', method: 'event', params: { type: flag('event') } }), 20);
    return;
  }
  if (method === 'ping') { send({ jsonrpc: '2.0', id, result: { pong: true, inFlight: 0 } }); return; }
  if (method === 'permissions/get') {
    send({ jsonrpc: '2.0', id, result: { accessibility: true, screenRecording: true, inputObservation: true } });
    return;
  }
  if (method === 'session/stop') {
    send({ jsonrpc: '2.0', id, result: { released: true, inFlight: 0 } });
    process.exit(0);
  }
  send({ jsonrpc: '2.0', id, result: { echo: method, params } });
});
reader.on('close', () => {
  // 宿主断开：释放本组件持有的输入状态后退出。
  if (has('hold-input')) process.stderr.write('released held input\n');
  process.exit(0);
});
