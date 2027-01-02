/**
 * 真实 OMP（omp acp）经 CreaOne 运行时的验收。默认跳过，只在显式要求时运行：
 *   CREAONE_REAL_OMP=1 [CREAONE_REAL_OMP_MODEL=<OMP 里的模型标识>] node --test test/omp-acp-real.test.mjs
 *
 * - 会向 OMP 自己登录的模型发送少量真实请求（可能计费），全部在临时工作区内进行；
 * - 不安装、不改动 OMP 的全局配置；OMP 会把这几轮的会话写进它自己的会话目录，用例结束时按临时工作区路径清理；
 * - 首次实测：omp 19.3.0，macOS 27.3（arm64），2026-12-18。Windows 安装版与 Finder 实机启动未测，
 *   这里只以「最小 PATH」模拟 Finder 启动时拿不到登录 shell PATH 的情况。
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createKeychain } from '../electron/keychain.ts';
import { OMP_ACP_ARGS } from '../src/runtime/harnesses/omp-acp.ts';
import { startRuntime } from './runtime-test-support.mjs';

const real = process.env.CREAONE_REAL_OMP === '1';
const model = process.env.CREAONE_REAL_OMP_MODEL ?? '';
const skip = real ? false : '需要本机已安装并登录 OMP；设置 CREAONE_REAL_OMP=1 运行（会发送真实模型请求）';
const timeout = 180_000;

async function until(check, message, attempts = 600) {
  for (let i = 0; i < attempts; i++) {
    const value = await check();
    if (value) return value;
    await delay(100);
  }
  assert.fail(message);
}

async function fixture(t) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-omp-real-')));
  const home = join(dir, 'home');
  const work = join(dir, 'work');
  const outside = join(dir, 'outside');
  mkdirSync(work);
  mkdirSync(outside);
  const host = createKeychain();
  let runtime;
  // 重启：先完整关闭上一个运行时，再以同一数据目录启动。
  const boot = async () => {
    if (runtime) await runtime.close();
    runtime = await startRuntime({ host, home, externalHarnesses: [] });
  };
  await boot();
  t.after(async () => {
    await runtime.close();
    rmSync(dir, { recursive: true, force: true });
    // OMP 按工作区路径归档会话：只清理这次临时工作区对应的那一个目录（系统临时目录下的路径会被折算成 -tmp-…）。
    const sessions = join(homedir(), '.omp', 'agent', 'sessions');
    for (const name of new Set(['-tmp-' + relative(realpathSync.native(tmpdir()), work).replaceAll('/', '-'),
      '--' + work.replaceAll('/', '-') + '--'])) {
      rmSync(join(sessions, name), { recursive: true, force: true });
    }
  });
  const api = async (path, method = 'GET', body) => {
    const { baseUrl, token } = runtime.config;
    const res = await fetch(baseUrl + path, {
      method, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeout),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    });
    const json = await res.json();
    assert.equal(json.code, 0, path + ' ' + json.message);
    return json.data;
  };
  const addHarness = (extra, env) => api('/harnesses/acp', 'POST', {
    name: 'Oh My Pi (ACP)', command: 'omp', args: [...OMP_ACP_ARGS], presetId: 'omp',
    ...(model ? { defaultModel: model } : {}), ...extra, ...(env ? { env } : {}),
  });
  const session = async (harnessId, permissionMode = 'standard') => {
    const workspace = await api('/workspaces', 'POST', { name: 'OMP 验收', kind: 'coding', rootPath: work });
    const created = await api('/sessions', 'POST', { workspaceId: workspace.id, scene: 'coding', title: 'OMP 验收', permissionMode });
    const path = '/sessions/' + created.id;
    await api(path + '/harness', 'POST', { harnessId });
    return path;
  };
  const events = async (path, turnId, type) => (await api(path + '/events'))
    .filter(event => event.payload.turnId === turnId && (!type || event.type === type));
  const send = (path, content) => api(path + '/messages', 'POST', { content });
  const waitTurn = async (path, turnId, expected = 'turn_completed') => {
    const terminal = await until(async () => (await events(path, turnId))
      .find(event => event.type === 'turn_error' || event.type === 'turn_completed'), '没有收到轮次结束事件');
    assert.equal(terminal.type, expected, JSON.stringify(terminal.payload));
    return events(path, turnId);
  };
  const reply = async (path, turnId) => {
    const all = await waitTurn(path, turnId);
    return all.filter(event => event.type === 'assistant_message').map(event => event.payload.content).join('');
  };
  const nextApproval = async (path, turnId) => {
    const pending = await until(async () => (await api(path + '/approvals'))[0], '没有等到审批请求');
    await api('/approvals/' + pending.approvalId + '/resolve', 'POST', { decision: 'reject' });
    return pending;
  };
  return { api, boot, work, outside, addHarness, session, events, send, waitTurn, reply, nextApproval };
}

test('探测：最小 PATH 下仍能找到 omp，受限预设、默认参数与未登录三种状态分别报告', { skip, timeout }, async t => {
  const f = await fixture(t);
  const previous = process.env.PATH;
  if (process.platform === 'darwin') process.env.PATH = '/usr/bin:/bin';
  let gated;
  try {
    gated = await f.addHarness();
  } finally {
    process.env.PATH = previous;
  }
  assert.equal(gated.available, true, gated.reason);
  assert.equal(gated.authenticated, true, gated.reason);
  assert.equal(gated.reason, null);
  assert.match(gated.version, /^\d+\.\d+/u);
  assert.ok(gated.executablePath.endsWith('omp'), gated.executablePath);
  assert.ok(gated.models.length > 0);
  assert.equal(gated.presetId, 'omp');
  assert.equal(gated.capabilities.writesBypassApproval, undefined);
  // 受限预设不是沙箱：即使写入都经审批，OMP 也不承担写入型 Worker。
  assert.equal(gated.capabilities.supportsWriteWorker, false);
  assert.equal(gated.capabilities.supportsResume, true);

  // 默认参数：write、edit 直接落盘。已连接也不标为通过。
  const bypass = await f.addHarness({ args: ['acp'] });
  assert.equal(bypass.available, true);
  assert.equal(bypass.authenticated, true);
  assert.equal(bypass.capabilities.writesBypassApproval, true);
  assert.equal(bypass.capabilities.supportsWriteWorker, false);
  assert.match(bypass.reason, /不经过 CreaOne 审批/u);

  // 指向一个空的 OMP 数据目录：握手与建会话成功，但没有登录态和可选模型。
  const empty = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-omp-empty-')));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  const signedOut = await f.addHarness({}, { PI_CODING_AGENT_DIR: empty });
  assert.equal(signedOut.available, true);
  assert.equal(signedOut.authenticated, false);
  assert.match(signedOut.reason, /尚未登录/u);
});

test('同会话两轮：首轮新建会话，次轮续接同一 OMP 会话', { skip, timeout }, async t => {
  const f = await fixture(t);
  const harness = await f.addHarness();
  const path = await f.session(harness.id);
  const first = await f.send(path, 'Reply with exactly the single word PONG and nothing else. Do not use any tools.');
  assert.match(await f.reply(path, first.turnId), /PONG/u);
  const second = await f.send(path,
    'What single word did you reply with a moment ago? Answer with only that word, in capitals. Do not use any tools.');
  assert.match(await f.reply(path, second.turnId), /PONG/u);
  const all = await f.api(path + '/events');
  assert.equal(all.some(event => event.type === 'harness_resume_fallback'), false, '续接成功时不应回退为新会话');
});

test('写入只经命令审批：拒绝后没有副作用，放行后才写入；工作区外写入同样先请求', { skip, timeout }, async t => {
  const f = await fixture(t);
  const harness = await f.addHarness();
  const path = await f.session(harness.id);
  // 让 OMP 执行一条写命令，在 CreaOne 弹出的审批上选择拒绝；返回这条审批记录。
  const ask = async (command, file) => {
    const turn = await f.send(path, `Use the bash tool to run exactly this one command and nothing else: ${command}`);
    const pending = await f.nextApproval(path, turn.turnId);
    assert.equal(pending.toolName, 'run_shell');
    assert.ok(pending.commandOrPath.includes(basename(file)), pending.commandOrPath);
    await f.waitTurn(path, turn.turnId);
    return pending;
  };
  const inside = join(f.work, 'created.txt');
  await ask(`printf 'hello' > created.txt`, inside);
  assert.equal(existsSync(inside), false, '拒绝后不得写入工作区文件');
  const external = join(f.outside, 'outside.txt');
  await ask(`printf 'outside' > ${external}`, 'outside.txt');
  assert.equal(existsSync(external), false, '拒绝后不得写入工作区外文件');

  const turn = await f.send(path, 'Use the bash tool to run exactly this one command and nothing else: printf \'hello\' > created.txt');
  const pending = await until(async () => (await f.api(path + '/approvals'))[0], '没有等到审批请求');
  await f.api('/approvals/' + pending.approvalId + '/resolve', 'POST', { decision: 'allow_once' });
  await f.waitTurn(path, turn.turnId);
  assert.equal(readFileSync(inside, 'utf8'), 'hello');
});

test('停止后没有残留任务；旧队列保持暂停，重启后也不会自动恢复', { skip, timeout }, async t => {
  const f = await fixture(t);
  const harness = await f.addHarness();
  const path = await f.session(harness.id);
  const loop = join(f.work, 'loop.log');
  const turn = await f.send(path, 'Use the bash tool to run exactly this one command and nothing else, then wait for it to finish: '
    + 'for i in $(seq 1 400); do echo $i >> loop.log; sleep 0.25; done');
  const pending = await until(async () => (await f.api(path + '/approvals'))[0], '没有等到审批请求');
  await f.api('/approvals/' + pending.approvalId + '/resolve', 'POST', { decision: 'allow_once' });
  await until(() => existsSync(loop) && readFileSync(loop, 'utf8').split('\n').filter(Boolean).length >= 3, '命令没有开始写文件');
  // 执行中排队的消息：停止后必须留在队列里等待确认。
  const queued = await f.api(path + '/queue', 'POST', { content: '排队消息，不应自动发送' });
  assert.equal(queued.items.length, 1);
  await f.api(path + '/abort', 'POST', { turnId: turn.turnId });
  const ended = await f.waitTurn(path, turn.turnId);
  assert.equal(ended.find(event => event.type === 'turn_completed').payload.finishReason, 'aborted');
  const lines = () => readFileSync(loop, 'utf8').split('\n').filter(Boolean).length;
  const stopped = lines();
  await delay(1500);
  assert.equal(lines(), stopped, '停止后后台命令不得继续写文件');
  if (process.platform !== 'win32') {
    let leftovers = '';
    try { leftovers = execFileSync('pgrep', ['-f', 'seq 1 400'], { encoding: 'utf8' }); } catch { /* 没有残留进程。 */ }
    assert.equal(leftovers, '', '停止后不得残留后台任务');
  }
  const paused = await f.api(path + '/queue');
  assert.equal(paused.paused, '上一轮已停止');
  assert.deepEqual(paused.items.map(item => item.input.content), ['排队消息，不应自动发送']);

  await f.boot();
  const after = await f.api(path + '/queue');
  assert.ok(after.paused);
  assert.deepEqual(after.items.map(item => item.input.content), ['排队消息，不应自动发送']);
  const history = await f.api(path + '/events');
  await delay(1500);
  assert.equal((await f.api(path + '/queue')).items.length, 1, '重启后不得自动发送旧队列');
  assert.deepEqual((await f.api(path + '/events')).filter(event => event.type === 'user_message').length,
    history.filter(event => event.type === 'user_message').length);
});
