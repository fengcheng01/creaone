import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { terminateTree } from '../src/platform/process.ts';
import { startFakeModel, writeToolCalls } from '../test/fixtures/fake-model.mjs';

function option(name, fallback) {
  const index = process.argv.indexOf('--' + name);
  return index >= 0 ? process.argv[index + 1] : fallback;
}
const executable = option('executable');
const reportPath = resolve(option('report', 'packaged-acceptance.json'));
const version = option('version');
const dataDirectory = resolve(option('data-dir'));
const seedOnly = process.argv.includes('--seed-only');
const expectLegacy = option('expect-legacy');
const firstStartReport = option('first-start-report');
if (!executable || !version) throw new Error('需要 --executable 与 --version');

function packagedArchitecture(path) {
  if (process.platform !== 'darwin') return process.arch;
  const architectures = execFileSync('/usr/bin/lipo', ['-archs', path], { encoding: 'utf8' }).trim().split(/\s+/u);
  if (architectures.length !== 1) throw new Error(`候选应用架构不唯一：${architectures.join(', ')}`);
  if (architectures[0] === 'arm64') return 'arm64';
  if (architectures[0] === 'x86_64') return 'x64';
  throw new Error(`不支持的候选应用架构：${architectures[0]}`);
}

const arch = packagedArchitecture(executable);
const checks = [];
let child;
let cdp;
let fake;
let appPort;
let activeCheck = 'packaged-startup';
const startedAt = new Date();

function record(name, detail = '') {
  activeCheck = name;
  checks.push({ name, status: 'passed', executed: true, skipped: false, simulated: false, detail });
  console.log(`PACKAGED_ACCEPTANCE ${name}: passed${detail ? ' — ' + detail : ''}`);
}

async function freePort() {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

class CdpClient {
  constructor(url) {
    this.socket = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
    this.ready = new Promise((resolveReady, rejectReady) => {
      this.socket.addEventListener('open', resolveReady, { once: true });
      this.socket.addEventListener('error', rejectReady, { once: true });
    });
    this.socket.addEventListener('message', event => {
      const message = JSON.parse(String(event.data));
      if (!message.id) return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    });
    this.socket.addEventListener('close', () => {
      for (const pending of this.pending.values()) pending.reject(new Error('调试连接已关闭'));
      this.pending.clear();
    });
  }

  async call(method, params = {}) {
    await this.ready;
    const id = this.nextId++;
    return new Promise((resolveCall, rejectCall) => {
      this.pending.set(id, { resolve: resolveCall, reject: rejectCall });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.call('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true,
    });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result?.value;
  }
}

async function waitFor(description, probe, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(100);
  }
  throw new Error(`等待${description}超时${lastError ? `：${lastError.message}` : ''}`);
}

async function launch() {
  await mkdir(dataDirectory, { recursive: true });
  const userData = join(dataDirectory, '..', 'user-data-' + version + '-' + (seedOnly ? 'seed' : 'full'));
  appPort = await freePort();
  child = spawn(executable, [
    `--remote-debugging-port=${appPort}`,
    `--user-data-dir=${userData}`,
    '--no-first-run',
    '--disable-background-networking',
  ], {
    env: {
      ...process.env,
      CREAONE_HOME: dataDirectory,
      CREAONE_UPDATE_FEED_URL: 'https://updates.test.invalid/latest.json',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-16_000); });
  const exited = Promise.withResolvers();
  let exitInfo;
  exited.promise.then(value => { exitInfo = value; });
  child.once('exit', (code, signal) => exited.resolve({ code, signal }));
  const target = await waitFor('Electron 调试页面', async () => {
    if (exitInfo) throw new Error(stderr || `应用提前退出：code=${exitInfo.code} signal=${exitInfo.signal}`);
    const response = await fetch(`http://127.0.0.1:${appPort}/json/list`);
    const targets = await response.json();
    return targets.find(item => item.type === 'page' && item.webSocketDebuggerUrl);
  }, 45_000);
  cdp = new CdpClient(target.webSocketDebuggerUrl);
  const config = await waitFor('工作台与运行时就绪', async () => {
    const value = await cdp.evaluate(`window.creaoneHost ? window.creaoneHost.getRuntimeConfig() : null`);
    return value?.baseUrl && value?.token ? value : null;
  }, 45_000);
  return { config, exited, get stderr() { return stderr; } };
}

async function stopApp(session) {
  if (!child) return;
  try { await cdp?.call('Browser.close'); } catch { /* 连接关闭与应用退出同时发生。 */ }
  const stopped = await Promise.race([
    session.exited.promise.then(() => true),
    delay(8_000).then(() => false),
  ]);
  if (!stopped && child.pid) {
    await terminateTree(child.pid).catch(() => {});
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await Promise.race([session.exited.promise, delay(3_000)]);
  }
  cdp = undefined;
  child = undefined;
}

function apiClient(config) {
  const endpoint = config.baseUrl.endsWith('/api/v1') ? config.baseUrl : config.baseUrl + '/api/v1';
  const raw = (path, method = 'GET', body, signal = AbortSignal.timeout(30_000)) => fetch(endpoint + path, {
    method, signal,
    headers: { Authorization: 'Bearer ' + config.token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const api = async (path, method, body) => {
    const response = await raw(path, method, body);
    const result = await response.json();
    assert.equal(result.code, 0, JSON.stringify(result));
    return result.data;
  };
  return { api, raw, endpoint, headers: { Authorization: 'Bearer ' + config.token } };
}

async function* frames(response) {
  let buffer = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const type = frame.match(/^event: (.+)$/mu)?.[1];
      const data = frame.match(/^data: (.+)$/mu)?.[1];
      if (type && data) yield { type, data: JSON.parse(data) };
    }
  }
}

async function messageStream(client, sessionId, content, onFrame) {
  const controller = new AbortController();
  const response = await client.raw(`/sessions/${sessionId}/stream`, 'GET', undefined,
    AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]));
  assert.equal(response.status, 200);
  const stream = frames(response);
  const sent = await client.api(`/sessions/${sessionId}/messages`, 'POST', { content });
  const observed = [];
  for await (const frame of stream) {
    if (frame.data.turnId && frame.data.turnId !== sent.turnId) continue;
    observed.push(frame);
    if (await onFrame(frame, sent)) break;
  }
  controller.abort();
  return { sent, observed };
}

async function seed(session, client) {
  activeCheck = 'first-start';
  const health = await client.api('/health');
  assert.equal(health.status, 'ok');
  assert.equal(health.version, version, '旧版本应用实际版本与种子数据版本不一致');
  const root = join(dataDirectory, 'legacy-workspace');
  await mkdir(root, { recursive: true });
  const workspace = await client.api('/workspaces', 'POST', {
    name: 'legacy-' + version, kind: 'coding', rootPath: root,
  });
  const target = await client.api('/sessions', 'POST', {
    workspaceId: workspace.id, title: 'legacy-session-' + version,
  });
  await writeFile(join(dataDirectory, `seed-${version}.json`), JSON.stringify({
    version, workspaceId: workspace.id, sessionId: target.id, title: target.title, seededAt: new Date().toISOString(),
  }, null, 2));
  record('first-start', `版本 ${version} 在隔离数据目录真实启动`);
  await stopApp(session);
}

async function fullAcceptance(session, client) {
  const smoke = await client.api('/health');
  assert.equal(smoke.status, 'ok');
  assert.equal(smoke.version, version, '打包应用实际版本与验收版本不一致');
  if (expectLegacy) {
    activeCheck = 'legacy-migration';
    const receipt = JSON.parse(await readFile(join(dataDirectory, `seed-${expectLegacy}.json`), 'utf8'));
    const workspaces = await client.api('/workspaces');
    assert.ok(workspaces.some(item => item.id === receipt.workspaceId), '旧版本工作区迁移后丢失');
    const sessions = await client.api('/sessions?workspaceId=' + encodeURIComponent(receipt.workspaceId));
    const legacySession = sessions.find(item => item.id === receipt.sessionId);
    assert.ok(legacySession, '旧版本会话迁移后丢失');
    assert.equal(legacySession.title, receipt.title, '旧版本会话迁移后内容变化');
    record('legacy-migration', `${expectLegacy} -> ${version}`);
  }

  const readerPreviewContent = 'reader-preview-start\n' +
    'reader-preview-line\n'.repeat(80_000) + 'reader-preview-end\n';
  let readerPreviewToolRequested = false;
  fake = await startFakeModel({
    respond({ task, toolCount, write }) {
      if (typeof task === 'string' && task.includes('停止验收')) return 'hold';
      if (typeof task === 'string' && task.includes('扩展预览验收')) {
        if (!readerPreviewToolRequested) {
          readerPreviewToolRequested = true;
          writeToolCalls(write, ['write_file', { path: 'reader-preview.txt', content: readerPreviewContent }]);
        } else {
          write({ content: '扩展预览验收完成' }, 'stop');
        }
        return true;
      }
      if (typeof task === 'string' && task.includes('审批验收')) {
        if (!toolCount) writeToolCalls(write, ['run_shell', { command: 'python3 -c "print(1)"' }]);
        else write({ content: '审批验收完成' }, 'stop');
        return true;
      }
      if (typeof task === 'string' && task.includes('持久化验收')) {
        write({ content: '核心会话持久化验收完成' }, 'stop');
        return true;
      }
      return false;
    },
  });
  // 工作空间必须位于 CreaOne 的运行时数据目录之外，否则真实终端工具会按设计拒绝执行。
  const workspaceRoot = join(dataDirectory, '..', 'workspace');
  await mkdir(workspaceRoot, { recursive: true });
  if (!existsSync(join(workspaceRoot, '.git'))) {
    execFileSync('git', ['-C', workspaceRoot, 'init', '-q']);
    execFileSync('git', ['-C', workspaceRoot, 'config', 'user.name', 'CreaOne Acceptance']);
    execFileSync('git', ['-C', workspaceRoot, 'config', 'user.email', 'acceptance@creaone.invalid']);
    await writeFile(join(workspaceRoot, 'README.md'), '# packaged acceptance\n');
    execFileSync('git', ['-C', workspaceRoot, 'add', 'README.md']);
    execFileSync('git', ['-C', workspaceRoot, 'commit', '-qm', 'acceptance baseline']);
  }
  const workspace = await client.api('/workspaces', 'POST', {
    name: 'packaged-acceptance', kind: 'coding', rootPath: workspaceRoot,
  });
  activeCheck = 'model-configuration';
  let model;
  try {
    model = await client.api('/models', 'POST', {
      name: 'packaged-acceptance', apiType: 'openai-compatible', baseUrl: fake.baseUrl,
      apiKey: 'smoke-secret', models: ['primary'], isDefault: true,
    });
  } catch (error) {
    throw new Error(`模型配置写入失败；打包应用必须能使用系统钥匙串保存密钥：${
      error instanceof Error ? error.message : String(error)
    }`, { cause: error });
  }
  await client.api('/models/discover', 'POST', { providerId: model.id });
  await client.api('/app/agent/config', 'PATCH', { defaultPermissionMode: 'standard', defaultHarnessId: '' });
  const target = await client.api('/sessions', 'POST', {
    workspaceId: workspace.id, title: 'packaged-acceptance',
  });

  activeCheck = 'core-session';
  const coreRun = await messageStream(client, target.id, '持久化验收', frame =>
    frame.type === 'turn_completed' || frame.type === 'turn_error');
  const events = await client.api(`/sessions/${target.id}/events`);
  assert.ok(events.some(event => event.type === 'assistant_message' &&
    event.payload.content.includes('核心会话持久化验收完成')),
  '核心会话没有持久化模型回复：' + JSON.stringify(coreRun.observed.filter(frame => frame.type === 'turn_error')));
  record('core-session', '真实应用、真实 SQLite 与本地隔离模型完成一轮会话');

  activeCheck = 'approval';
  let approvalResolved = false;
  await messageStream(client, target.id, '审批验收', async frame => {
    if (frame.type === 'approval_required' && !approvalResolved) {
      approvalResolved = true;
      await client.api(`/approvals/${frame.data.approvalId}/resolve`, 'POST', { decision: 'allow_once' });
    }
    return frame.type === 'turn_completed' || frame.type === 'turn_error';
  });
  assert.equal(approvalResolved, true, '审批验收未进入真实审批门禁');
  record('approval', '高权限工具等待用户确认后才继续');

  activeCheck = 'stop';
  let aborted = false;
  await messageStream(client, target.id, '停止验收', async frame => {
    if (!aborted && frame.type === 'turn_started') {
      aborted = true;
      await client.api(`/sessions/${target.id}/abort`, 'POST', {});
    }
    return aborted && (frame.type === 'turn_error' || frame.type === 'turn_completed');
  });
  assert.equal(aborted, true, '停止验收到停止点');
  await waitFor('会话停止后退出运行态', async () =>
    (await client.api('/activity')).find(item => item.sessionId === target.id)?.status !== 'running', 15_000);
  record('stop', '进行中的模型请求被真实停止并进入终态');

  if (process.platform === 'darwin') {
    activeCheck = 'artifact-reader-preview';
    let readerApprovalResolved = false;
    await messageStream(client, target.id, '扩展预览验收', async frame => {
      if (frame.type === 'approval_required' && !readerApprovalResolved) {
        readerApprovalResolved = true;
        await client.api(`/approvals/${frame.data.approvalId}/resolve`, 'POST', { decision: 'allow_once' });
      }
      return frame.type === 'turn_completed' || frame.type === 'turn_error';
    });
    assert.equal(readerApprovalResolved, true, '合成文件写入未进入真实审批门禁');
    const readerEvents = await client.api(`/sessions/${target.id}/events`);
    const snapshotEvent = readerEvents.findLast(event => event.type === 'snapshot_created' &&
      event.payload?.snapshot?.filePath === 'reader-preview.txt');
    const snapshotId = snapshotEvent?.payload?.snapshot?.id;
    assert.ok(snapshotId, '合成文件预览没有生成真实文件快照');
    const query = new URLSearchParams({
      source: 'file_snapshot', path: 'reader-preview.txt', page: '0',
    });
    const firstPage = await client.api(
      `/sessions/${target.id}/diff/${encodeURIComponent(snapshotId)}?${query}`,
    );
    assert.ok(firstPage.pages > 1, `合成文件差异未进入分页读取：${firstPage.pages}`);
    assert.match(firstPage.text, /reader-preview-start/u);
    query.set('page', String(firstPage.pages - 1));
    const lastPage = await client.api(
      `/sessions/${target.id}/diff/${encodeURIComponent(snapshotId)}?${query}`,
    );
    assert.match(lastPage.text, /reader-preview-end/u);
    record('artifact-reader-preview', '打包应用加载 SQLite 读取扩展并完成大型合成文件分页预览');
  }

  activeCheck = 'window-restore';
  await cdp.evaluate(`window.creaoneHost.windowControl('close-to-tray')`);
  await waitFor('窗口进入托盘', async () =>
    (await cdp.evaluate(`window.creaoneHost.getWorkbenchWindowState()`))?.state === 'tray');
  const second = spawn(executable, [`--user-data-dir=${join(dataDirectory, '..', 'user-data-' + version + '-full')}`, '--no-first-run'], {
    env: { ...process.env, CREAONE_HOME: dataDirectory }, stdio: 'ignore', windowsHide: true,
    detached: process.platform !== 'win32',
  });
  await waitFor('第二实例唤起托盘窗口', async () =>
    (await cdp.evaluate(`window.creaoneHost.getWorkbenchWindowState()`))?.state === 'visible');
  await Promise.race([
    new Promise(resolve => second.once('exit', resolve)),
    delay(5_000),
  ]);
  if (second.exitCode === null) await terminateTree(second.pid).catch(() => second.kill('SIGKILL'));
  record('window-restore', '关闭到托盘后由第二实例恢复可见窗口');

  if (process.platform === 'win32') {
    activeCheck = 'windows-taskbar-restore';
    const before = await cdp.evaluate(`window.creaoneHost.getWorkbenchWindowState()`);
    await cdp.evaluate(`window.creaoneHost.windowControl('minimize')`);
    await waitFor('窗口进入 Windows 最小化状态', async () =>
      (await cdp.evaluate(`window.creaoneHost.getWorkbenchWindowState()`))?.state === 'minimized');
    execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', fileURLToPath(new URL('./restore-windows-taskbar.ps1', import.meta.url)),
      '-ProcessId', String(child.pid),
    ], { stdio: 'pipe', windowsHide: true });
    await waitFor('Windows 任务栏动作恢复窗口', async () => {
      const state = await cdp.evaluate(`window.creaoneHost.getWorkbenchWindowState()`);
      return state?.state === 'visible' && state.restoreSeq > before.restoreSeq;
    });
    const after = await cdp.evaluate(`window.creaoneHost.getWorkbenchWindowState()`);
    assert.ok(after.restoreSeq > before.restoreSeq, '任务栏恢复没有产生新的恢复事件');
    record('windows-taskbar-restore', '系统最小化后由 Win32 SW_RESTORE 恢复可见并触发重绘');
  }

  activeCheck = 'notification';
  const notified = await cdp.evaluate(`window.creaoneHost.notifyTest()`);
  assert.equal(notified, true, '系统通知 API 未能调用');
  record('notification', '打包应用通过 Electron 系统通知 API 发出测试通知');

  if (!firstStartReport) throw new Error('缺少独立的首次启动验收报告，不能把迁移启动冒充首次启动');
  activeCheck = 'first-start-evidence';
  const first = JSON.parse(await readFile(resolve(firstStartReport), 'utf8'));
  assert.equal(first.status, 'passed', '首次启动报告未通过');
  assert.equal(first.version, version, '首次启动报告版本与候选版本不一致');
  assert.equal(first.platform, process.platform, '首次启动报告平台与验收平台不一致');
  assert.equal(first.arch, arch, '首次启动报告架构与验收架构不一致');
  assert.equal(resolve(first.executable), resolve(executable), '首次启动报告不是由当前候选可执行文件生成');
  const firstCheck = first.checks?.find(check => check.name === 'first-start' && check.status === 'passed');
  assert.ok(firstCheck?.executed && !firstCheck.skipped && !firstCheck.simulated, '首次启动报告未实际通过');
  checks.unshift({ ...firstCheck, detail: firstCheck.detail || '候选应用首次启动通过' });
  if (option('upgrade-from-version')) {
    activeCheck = 'previous-release-upgrade';
    const previous = option('upgrade-from-version');
    assert.ok(existsSync(join(dataDirectory, `seed-${previous}.json`)), '上一正式版数据收据不存在');
    record('previous-release-upgrade', `${previous} -> ${version}`);
  }
  await stopApp(session);
}

try {
  if (!dataDirectory) throw new Error('需要 --data-dir');
  const session = await launch();
  const client = apiClient(session.config);
  if (seedOnly) await seed(session, client);
  else await fullAcceptance(session, client);
  const report = {
    schemaVersion: 1,
    platform: process.platform,
    arch,
    version,
    executable: resolve(executable),
    status: 'passed',
    startedAt: startedAt.toISOString(),
    completedAt: new Date().toISOString(),
    checks,
  };
  await mkdir(resolve(reportPath, '..'), { recursive: true });
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
} catch (error) {
  const report = {
    schemaVersion: 1,
    platform: process.platform,
    arch,
    version,
    executable: executable ? resolve(executable) : null,
    status: 'failed',
    startedAt: startedAt.toISOString(),
    completedAt: new Date().toISOString(),
    checks,
    failedCheck: activeCheck,
    firstError: error instanceof Error ? error.stack || error.message : String(error),
  };
  await mkdir(resolve(reportPath, '..'), { recursive: true });
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n').catch(() => {});
  console.error(report.firstError);
  process.exitCode = 1;
} finally {
  await fake?.close().catch(() => {});
  if (child?.pid) {
    await terminateTree(child.pid).catch(() => {});
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}
