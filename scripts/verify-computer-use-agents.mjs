import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { OrchestratorMcpServer } from '../src/runtime/orchestrator-mcp.ts';
import { SessionHostTools } from '../src/runtime/session-host-tools.ts';
import { Snapshots } from '../src/storage/snapshots.ts';
import { createDesktopRig } from '../test/fixtures/desktop-helper.mjs';

/**
 * Agent 兼容矩阵验收脚本：
 * 1. 先单独验证公共编排 MCP 通道的离线基线（工具发现、观察/直读、图片投影开关、令牌撤销）；
 * 2. 枚举仓库登记的内置与外部 Agent，严格区分离线通道基线与各 Agent 真实实机状态：
 *    默认模式绝不把共享通道离线测试冒充为某个外部 Agent 实机已通过。
 * 3. 传入 --live（可配合 --agent <id>）时，执行本机已安装 CLI 的真实版本探测并输出实测结果。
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
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--live') live = true;
    if (argv[i] === '--agent' && argv[i + 1]) agent = argv[++i];
  }
  return { live, agent };
}

function detectExecutable(command, probeVersion) {
  if (!command) return { installed: true, detail: '内置', version: 'builtin' };
  const locator = process.platform === 'win32' ? 'where' : 'which';
  try {
    const out = execFileSync(locator, [command], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const first = out.split(/\r?\n/u)[0] ?? '';
    if (!first) return { installed: false, detail: '未安装', version: null };
    let version = null;
    if (probeVersion) {
      try {
        const raw = execFileSync(first, ['--version'], {
          encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 4000,
        }).trim();
        version = (raw.split(/\r?\n/u)[0] ?? '').slice(0, 64) || 'unknown';
      } catch {
        version = '版本探测失败';
      }
    }
    return { installed: true, detail: first, version };
  } catch {
    return { installed: false, detail: '未安装', version: null };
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

const { live, agent } = parseArgs(process.argv.slice(2));
const channel = await verifySharedMcpChannel();
const selected = agent ? HARNESS_ENTRIES.filter(entry => entry.id === agent) : HARNESS_ENTRIES;
if (agent && selected.length === 0) {
  console.error(`未知 Agent 标识：${agent}`);
  process.exit(1);
}

const rows = selected.map(entry => {
  const probe = detectExecutable(entry.command, live);
  const cell = entry.id === 'native'
    ? '内置测试已覆盖（待真实模型对话）'
    : probe.installed ? '待实机验证' : '未安装';
  const liveNote = !entry.command
    ? '内置通道（real 模型待对话验收）'
    : !probe.installed ? '未安装'
      : live ? `CLI 已探测（${probe.version ?? 'unknown'}），待真实对话 MCP 验收`
        : '已安装，未执行 --live 探测 / 待实机对话验证';
  return { ...entry, installed: probe.installed, version: probe.version, cell, liveNote };
});

const lines = [
  '## 公共编排 MCP 通道离线基线',
  '',
  `- 通道校验：${channel.ok ? `通过（已暴露 ${channel.toolCount} 个 desktop_* 工具，含授权确认/直读/图片开关/令牌撤销）` : '失败'}`,
  '- 说明：以上仅代表公共编排 MCP 通道自身离线契约通过，**不代表各外部 Agent CLI 已完成实机对话验证**。',
  '',
  '## 各 Agent 兼容矩阵（实事求是口径）',
  '',
  '| Agent | 通道 | 本机 CLI | 工具发现 | 语义观察/直读/动作 | 图像或文本降级 | 取消/撤销 | 实机状态 |',
  '|---|---|---|---|---|---|---|---|',
];
for (const row of rows) {
  const cliText = !row.command ? '内置' : row.installed ? (live && row.version ? `已安装 (${row.version})` : '已检测到') : '未安装';
  lines.push(`| ${row.label} | ${row.channel} | ${cliText} | ${row.cell} | ${row.cell} | ${row.cell} | ${row.cell} | ${row.liveNote} |`);
}
console.log(lines.join('\n'));
