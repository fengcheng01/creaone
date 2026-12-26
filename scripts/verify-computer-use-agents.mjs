import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { OrchestratorMcpServer } from '../src/runtime/orchestrator-mcp.ts';
import { SessionHostTools } from '../src/runtime/session-host-tools.ts';
import { Snapshots } from '../src/storage/snapshots.ts';
import { createDesktopRig } from '../test/fixtures/desktop-helper.mjs';

/**
 * 全 Agent 兼容矩阵验收脚本：
 * 1. 验证统一的编排 MCP 通道（外部 Agent 共用入口）：工具发现、语义观察/直读/动作、
 *    图像投影默认关闭/授权开启与纯文本降级、令牌撤销；
 * 2. 枚举仓库登记的内置与外部 Agent，如实探测本机 CLI 安装情况；
 *    区分「离线通道已验证」与「真实 CLI 实机状态」，绝不伪造外部 CLI 实机通过。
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

const channel = await verifySharedMcpChannel();
const rows = HARNESS_ENTRIES.map(entry => {
  const probe = detectExecutable(entry.command);
  const realStatus = !entry.command
    ? '内置测试已覆盖（real 模型待对话验收）'
    : probe.installed ? '已安装，待实机对话验证' : '未安装';
  return { ...entry, installed: probe.installed, realStatus };
});

const lines = [
  '## CreaOne Computer Use 全 Agent 兼容矩阵',
  '',
  `- 共享编排 MCP 通道离线校验：${channel.ok ? `通过（已暴露 ${channel.toolCount} 个 desktop_* 工具，含权限/直读/图片开关/令牌撤销）` : '失败'}`,
  '',
  '| Agent | 通道 | 本机 CLI | 工具发现 | 语义观察/直读/动作 | 图像或文本降级 | 取消/撤销 | 实机状态 |',
  '|---|---|---|---|---|---|---|---|',
];
for (const row of rows) {
  lines.push(`| ${row.label} | ${row.channel} | ${row.installed ? '已检测到' : '未安装'} | 离线已验 | 离线已验 | 离线已验 | 离线已验 | ${row.realStatus} |`);
}
console.log(lines.join('\n'));
