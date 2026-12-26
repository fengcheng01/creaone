import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKeychain } from '../electron/keychain.ts';
import { createSimulatedDesktop, sampleDesktop } from '../src/integrations/computer-use/simulated-driver.ts';
import { OrchestratorMcpServer } from '../src/runtime/orchestrator-mcp.ts';
import { startRuntime } from '../src/runtime/server.ts';
import { SessionHostTools } from '../src/runtime/session-host-tools.ts';
import { Snapshots } from '../src/storage/snapshots.ts';
import { createDesktopRig } from '../test/fixtures/desktop-helper.mjs';
import { stream } from './verify-smoke.mjs';

/**
 * Agent 兼容矩阵验收脚本：
 * 1. 先单独验证公共编排 MCP 通道的离线基线（工具发现、观察/直读、图片投影开关、令牌撤销）；
 * 2. 默认模式严格区分离线基线与各外部 Agent 实机状态，绝不把共享通道离线测试冒充为某个外部 Agent 实机通过；
 * 3. 传入 --live（可配合 --agent <id> 与 --timeout <ms>）时，启动隔离的 CreaOne 运行时与模拟桌面，
 *    通过真实 GET /harnesses 与隔离会话向本机已安装且已认证的外部 Agent 发起只读对话，
 *    仅在真实观测到来自该 Agent 的 desktop_* 调用且 turn_completed 时判定为实机通过。
 */
const HARNESS_ENTRIES = [
  { id: 'native', label: 'Native（内置 Agent）', command: null, channel: '内置 agent-loop' },
  { id: 'codex', label: 'Codex', command: 'codex', channel: '编排 MCP' },
  { id: 'claude-code', label: 'Claude Code', command: 'claude', channel: '编排 MCP' },
  { id: 'pi', label: 'Pi', command: 'pi', channel: '编排 MCP' },
  { id: 'opencode', label: 'OpenCode', command: 'opencode', channel: '编排 MCP' },
  { id: 'omp', label: 'OMP', command: 'omp', channel: '编排 MCP' },
  { id: 'deepseek-harness', label: 'DSH', command: 'dsh', channel: '编排 MCP' },
  { id: 'mimo-code', label: 'MiMo Code', command: 'mimo', channel: '编排 MCP' },
  { id: 'antigravity', label: 'Antigravity', command: 'agy', channel: '编排 MCP' },
  { id: 'qoder', label: 'Qoder', command: 'qoder', channel: '编排 MCP' },
  { id: 'qoder-cn', label: 'Qoder CN', command: 'qodercn', channel: '编排 MCP' },
  { id: 'zcode', label: 'ZCode', command: 'acp-extension-zcode', channel: '编排 MCP' },
];

function parseArgs(argv) {
  let live = false;
  let agent = null;
  let timeoutMs = 45_000;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--live') live = true;
    if (argv[i] === '--agent' && argv[i + 1]) agent = argv[++i];
    if (argv[i] === '--timeout' && argv[i + 1]) timeoutMs = Math.max(5000, Number(argv[++i]) || 45_000);
  }
  return { live, agent, timeoutMs };
}

function detectExecutable(command) {
  if (!command) return { installed: true, detail: '内置' };
  const locator = process.platform === 'win32' ? 'where' : 'which';
  try {
    const out = execFileSync(locator, [command], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const first = out.split(/\r?\n/u)[0] ?? '';
    return { installed: Boolean(first), detail: first || '已找到' };
  } catch {
    return { installed: false, detail: '未安装' };
  }
}

async function verifySharedMcpChannel() {
  const cleanups = [];
  const t = { after: fn => cleanups.push(fn) };
  try {
    const rig = await createDesktopRig(t, { config: { stage: 'm3', sessionImageProjection: true, externalImageProjection: false } });
    const hostTools = new SessionHostTools({
      store: rig.store,
      snapshots: new Snapshots(rig.store, rig.home),
      browser: { get: () => ({ supported: false }) },
      gate: rig.gate,
      publish() {},
      denials: { wasDeniedInTurn: () => false, noteDeniedOperation() {} },
      desktop: rig.manager,
    });
    const context = { sessionId: rig.session.id, turnId: 'matrix-turn', depth: 0, masterHarness: 'codex', signal: new AbortController().signal };
    const server = await new OrchestratorMcpServer({
      listAgents: () => [],
      readSessionHistory: scope => scope,
    }, scope => scope.turnId === 'matrix-turn', hostTools).start();
    cleanups.push(() => server.close());

    const token = server.issueSessionToken(context);
    const rpc = async (method, params) => {
      const response = await fetch(server.url, {
        method: 'POST',
        signal: AbortSignal.timeout(15000),
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token,
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }),
      });
      if (response.status !== 200) return { status: response.status };
      return (await response.json()).result;
    };

    const listed = await rpc('tools/list', {});
    const toolNames = listed.tools.map(tool => tool.name);
    assert.ok(toolNames.includes('desktop_list_targets'));
    assert.ok(toolNames.includes('desktop_observe'));
    assert.ok(toolNames.includes('desktop_read'));
    assert.ok(toolNames.includes('desktop_act'));
    assert.ok(toolNames.includes('desktop_screenshot'));

    const targets = (await rpc('tools/call', { name: 'desktop_list_targets', arguments: {} })).structuredContent.result;
    const targetRef = targets.targets.find(item => item.appId === 'com.example.notes').targetRef;
    const obsPromise = rpc('tools/call', {
      name: 'desktop_observe',
      arguments: { targetRef, scope: { capabilities: ['read', 'act', 'vision'] } },
    });
    const approval = await rig.nextApproval();
    rig.gate.resolve(approval.approvalId, 'allow_once');
    const observation = (await obsPromise).structuredContent.result;
    assert.ok(observation.windowBindingId);

    const readRes = (await rpc('tools/call', {
      name: 'desktop_read',
      arguments: { windowBindingId: observation.windowBindingId, mode: 'table' },
    })).structuredContent.result;
    assert.equal(readRes.rowsRead, 4);

    // 默认禁用外部图片投影：仅返回句柄与说明
    const textFallback = await rpc('tools/call', {
      name: 'desktop_screenshot',
      arguments: { windowBindingId: observation.windowBindingId },
    });
    assert.equal(textFallback.content.some(part => part.type === 'image'), false);

    // 开启外部图片投影：返回标准 MCP image block
    rig.store.patchComputerUseConfig({ externalImageProjection: true });
    const withImage = await rpc('tools/call', {
      name: 'desktop_screenshot',
      arguments: { windowBindingId: observation.windowBindingId },
    });
    assert.equal(withImage.content.some(part => part.type === 'image'), true);

    // 撤销令牌后拒绝继续调用
    server.revokeSessionToken(token);
    const afterRevoke = await rpc('tools/list', {});
    assert.equal(afterRevoke.status, 401);

    return { ok: true, toolCount: toolNames.filter(name => name.startsWith('desktop_')).length };
  } finally {
    for (const fn of cleanups.reverse()) await fn?.();
  }
}

async function runLiveMatrix(selected, timeoutMs) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-agent-live-')));
  const bridge = createSimulatedDesktop({ apps: sampleDesktop() });
  const runtime = await startRuntime({ host: { ...createKeychain(), desktop: bridge }, home });
  const { baseUrl, token } = runtime.config;
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const raw = (path, method = 'GET', body, signal) => fetch(baseUrl + path, {
    method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: signal ?? AbortSignal.timeout(15000),
  });
  const api = async (path, method = 'GET', body) => {
    const res = await raw(path, method, body);
    const json = await res.json();
    if (json.code !== 0) throw new Error(json.message || `HTTP ${res.status}`);
    return json.data;
  };

  try {
    await api('/computer-use', 'PATCH', { enabled: true, stage: 'm3' });
    const harnesses = await api('/harnesses');
    const byId = new Map(harnesses.map(item => [item.id, item]));
    const rows = [];

    for (const entry of selected) {
      if (entry.id === 'native') {
        rows.push({
          ...entry, cli: '内置', statusCell: '内置测试已覆盖（待真实模型对话）',
          liveNote: '内置通道（real 模型需配置连接后实测）', outcome: 'skipped',
        });
        continue;
      }
      const info = byId.get(entry.id);
      if (!info || !info.available) {
        rows.push({
          ...entry, cli: '未安装', statusCell: '未安装',
          liveNote: info?.reason ? `不可用（${info.reason}）` : '未安装', outcome: 'not_installed',
        });
        continue;
      }
      const cliLabel = info.version ? `已安装 (${info.version})` : '已安装';
      if (!info.authenticated) {
        rows.push({
          ...entry, cli: cliLabel, statusCell: '已安装未登录',
          liveNote: '已安装未登录（跳过）', outcome: 'skipped',
        });
        continue;
      }

      // 在隔离会话中发送严格只读提示词，只允许调用 desktop_status 与 desktop_list_targets。
      const beforeRequests = bridge.simulate.requests.length;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs);
      try {
        const session = await api('/sessions', 'POST', {
          workspaceId: 'personal', title: `实机只读探测 ${entry.id}`, harnessId: entry.id,
        });
        const liveStream = await stream(await raw('/sessions/' + session.id + '/stream', 'GET', undefined, controller.signal));
        await api('/sessions/' + session.id + '/messages', 'POST', {
          content: '只读连通性测试：请仅调用 desktop_status 和 desktop_list_targets 工具，不要修改任何文件或执行任何桌面动作，然后简短回复是否看到了 Notes 应用。',
        });
        let completed = false;
        let turnError = null;
        for await (const event of liveStream) {
          if (event.type === 'turn_error') {
            turnError = event.data?.message ?? 'turn_error';
            break;
          }
          if (event.type === 'turn_completed') {
            completed = true;
            break;
          }
        }
        const deltaRequests = bridge.simulate.requests.slice(beforeRequests);
        const sawListTargets = deltaRequests.some(req => req.method === 'targets/list');
        if (completed && sawListTargets) {
          rows.push({
            ...entry, cli: cliLabel, statusCell: '实机通过（只读）',
            liveNote: `实机通过：已观测到 targets/list（${deltaRequests.length} 次 RPC）`, outcome: 'passed',
          });
        } else if (turnError) {
          rows.push({
            ...entry, cli: cliLabel, statusCell: '实机失败',
            liveNote: `实机失败（${String(turnError).slice(0, 60)}）`, outcome: 'failed',
          });
        } else if (completed && !sawListTargets) {
          rows.push({
            ...entry, cli: cliLabel, statusCell: '实机失败',
            liveNote: '实机失败（轮次结束但未观测到 desktop_list_targets 调用）', outcome: 'failed',
          });
        } else {
          rows.push({
            ...entry, cli: cliLabel, statusCell: '实机失败',
            liveNote: '实机失败（流提前结束或超时）', outcome: 'failed',
          });
        }
      } catch (error) {
        const msg = error?.name === 'AbortError' ? 'timeout' : (error?.message ?? 'unknown');
        rows.push({
          ...entry, cli: cliLabel, statusCell: '实机失败',
          liveNote: `实机失败（${String(msg).slice(0, 60)}）`, outcome: 'failed',
        });
      } finally {
        clearTimeout(timer);
      }
    }
    return rows;
  } finally {
    await runtime.close().catch(() => {});
    rmSync(home, { recursive: true, force: true });
  }
}

const { live, agent, timeoutMs } = parseArgs(process.argv.slice(2));
const channel = await verifySharedMcpChannel();
const selected = agent ? HARNESS_ENTRIES.filter(entry => entry.id === agent) : HARNESS_ENTRIES;
if (agent && selected.length === 0) {
  console.error(`未知 Agent 标识：${agent}`);
  process.exit(1);
}

let rows;
if (live) {
  rows = await runLiveMatrix(selected, timeoutMs);
} else {
  rows = selected.map(entry => {
    const probe = detectExecutable(entry.command);
    const statusCell = entry.id === 'native'
      ? '内置测试已覆盖（待真实模型对话）'
      : probe.installed ? '待实机验证' : '未安装';
    const liveNote = !entry.command
      ? '内置通道（real 模型待对话验收）'
      : probe.installed ? '已安装，未执行 --live 真实对话验收' : '未安装';
    return { ...entry, cli: !entry.command ? '内置' : probe.installed ? '已检测到' : '未安装', statusCell, liveNote, outcome: 'offline' };
  });
}

const lines = [
  '## 公共编排 MCP 通道离线基线',
  '',
  `- 通道校验：${channel.ok ? `通过（已暴露 ${channel.toolCount} 个 desktop_* 工具，含授权确认/直读/图片开关/令牌撤销）` : '失败'}`,
  '- 说明：以上仅代表公共编排 MCP 通道自身离线契约通过，**不代表各外部 Agent CLI 已完成实机对话验证**。',
  '',
  `## 各 Agent 兼容矩阵（模式：${live ? 'live 真实运行时只读对话' : '默认探测 / 实事求是口径'}）`,
  '',
  '| Agent | 通道 | 本机 CLI | 工具发现 | 语义观察/直读/动作 | 图像或文本降级 | 取消/撤销 | 实机状态 |',
  '|---|---|---|---|---|---|---|---|',
];
for (const row of rows) {
  const otherCols = row.outcome === 'passed' ? '待动作实测' : row.statusCell;
  lines.push(`| ${row.label} | ${row.channel} | ${row.cli} | ${row.statusCell} | ${otherCols} | ${row.outcome === 'passed' ? '待实测' : row.statusCell} | ${row.outcome === 'passed' ? '待实测' : row.statusCell} | ${row.liveNote} |`);
}
console.log(lines.join('\n'));

if (live && agent && rows.some(row => row.outcome !== 'passed')) {
  process.exit(1);
}
