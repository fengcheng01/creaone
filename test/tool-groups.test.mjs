import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test';
import { createKeychain } from '../electron/keychain.ts';
import { AgentLoop } from '../src/runtime/agent-loop.ts';
import { resolveDefaultMaxOutputTokens } from '../src/runtime/models.ts';
import { ORCHESTRATOR_MCP_NAME } from '../src/runtime/orchestrator-mcp.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';
import { Store } from '../src/storage/db.ts';
import { Snapshots } from '../src/storage/snapshots.ts';
import { resolveToolGroups } from '../src/runtime/tool-groups.ts';

const usage = { inputTokens: { total: 10 }, outputTokens: { total: 5 } };
const textResponse = id => ({ stream: simulateReadableStream({ chunks: [
  { type: 'text-start', id }, { type: 'text-delta', id, delta: '完成' }, { type: 'text-end', id },
  { type: 'finish', finishReason: { unified: 'stop' }, usage },
] }) });
const exportCall = callId => ({ stream: simulateReadableStream({ chunks: [
  { type: 'tool-call', toolCallId: callId, toolName: 'office_export_word',
    input: JSON.stringify({ path: '按需报告.docx', title: '按需', sections: [{ paragraphs: ['内容'] }] }) },
  { type: 'finish', finishReason: { unified: 'tool-calls' }, usage },
] }) });
// 个人空间没有工作区根目录，办公套件提供导出与预览三类工具。
const officeTools = ['emit_table_preview', 'office_export_spreadsheet', 'office_export_word'];

test('按需加载的工具组必须是已安装且可用的插件，全局已启用的不重复计入', () => {
  const plugins = [
    { id: 'coding-essentials', enabled: true, status: 'ready' },
    { id: 'office-suite', enabled: false, status: 'ready' },
    { id: 'work-browser', enabled: true, status: 'ready' },
    { id: 'review-triage-kit', enabled: false, status: 'error' },
  ];
  assert.deepEqual([...resolveToolGroups(plugins)], []);
  assert.deepEqual([...resolveToolGroups(plugins, ['office-suite', 'office-suite'])], ['office-suite']);
  assert.deepEqual([...resolveToolGroups(plugins, ['work-browser'])], []);
  assert.throws(() => resolveToolGroups(plugins, ['review-triage-kit']),
    { code: 40001, message: '工具组「review-triage-kit」未安装或不可用，无法按需加载' });
  // 编码基础是核心能力，不是可按需加载的工具组。
  assert.throws(() => resolveToolGroups(plugins, ['coding-essentials']),
    { code: 40001, message: '「coding-essentials」不是可按需加载的工具组' });
  assert.throws(() => resolveToolGroups(plugins, ['unknown']),
    { code: 40001, message: '「unknown」不是可按需加载的工具组' });
  // 全局关闭的插件状态是 disabled：已安装且没有加载错误，仍可按需加载。
  assert.deepEqual([...resolveToolGroups([
    { id: 'review-triage-kit', enabled: false, status: 'disabled' },
  ], ['review-triage-kit'])], ['review-triage-kit']);
});

test('内置引擎按任务加载工具组：只对本轮生效，加载的工具仍走原有审批', { timeout: 20_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-tool-groups-native-')));
  const model = new MockLanguageModelV3({
    doStream: [textResponse('a'), textResponse('b'), exportCall('call-1'), textResponse('c'), textResponse('d')],
  });
  const store = new Store(home);
  const session = store.createSession({ workspaceId: PERSONAL_WORKSPACE_ID, permissionMode: 'standard', scene: 'office' });
  const events = [];
  const agent = new AgentLoop(store, new Snapshots(store, home), {
    select: () => ({ id: model.modelId, provider: { apiType: 'openai-compatible' } }),
    contextWindow: () => 128_000,
    maxOutputTokens: selection => resolveDefaultMaxOutputTokens(selection),
    utility: selection => selection,
    connect: () => model,
  }, (type, data) => events.push({ type, data }));
  t.after(async () => { await agent.close(); store.close(); rmSync(home, { recursive: true, force: true }); });
  store.togglePlugin('office-suite', false);
  const resolved = new Set();
  const turn = async input => {
    const before = events.length;
    agent.start(session.id, { content: '导出报告', ...input });
    for (let attempt = 0; attempt < 600; attempt++) {
      const pending = events.slice(before).find(event => event.type === 'approval_required' &&
        !resolved.has(event.data.approvalId));
      if (pending) {
        resolved.add(pending.data.approvalId);
        agent.gate.resolve(pending.data.approvalId, 'reject');
      }
      const ended = events.slice(before).find(event => ['turn_completed', 'turn_error'].includes(event.type));
      if (ended) {
        assert.equal(ended.type, 'turn_completed', JSON.stringify(ended.data));
        return events.slice(before);
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('轮次未结束');
  };
  const toolNames = call => call.tools.map(tool => tool.name);

  // 没有按需加载时，全局关闭的办公套件不在工具清单里。
  await turn({});
  assert.equal(toolNames(model.doStreamCalls[0]).some(name => officeTools.includes(name)), false);
  // 本轮按需加载后出现在清单里。
  await turn({ toolGroups: ['office-suite'] });
  assert.ok(officeTools.every(name => toolNames(model.doStreamCalls[1]).includes(name)),
    toolNames(model.doStreamCalls[1]).join(','));
  // 标准权限下，加载进来的导出工具仍要人工确认；拒绝后不写文件。
  const third = await turn({ toolGroups: ['office-suite'] });
  const approval = third.find(event => event.type === 'approval_required');
  assert.equal(approval?.data.toolName, 'office_export_word');
  const rejected = third.find(event => event.type === 'tool_result' && event.data.callId === 'call-1');
  assert.equal(rejected.data.ok, false);
  assert.equal(rejected.data.code, 40301);
  assert.equal(existsSync(join(home, 'exports', session.id, '按需报告.docx')), false);
  // 下一轮不再加载：工具组只对指定它的那一轮生效，全局开关没有变化。
  await turn({});
  assert.equal(toolNames(model.doStreamCalls.at(-1)).some(name => officeTools.includes(name)), false);
  assert.equal(store.extensions().plugins.find(plugin => plugin.id === 'office-suite').enabled, false);
  // 加载出错的插件不能按需加载：直接派给内置引擎时以轮次错误如实返回（经会话路由时会更早拒绝）。
  store.run("UPDATE plugins SET status='error' WHERE id='office-suite'");
  const before = events.length;
  agent.start(session.id, { content: '继续', toolGroups: ['office-suite'] });
  let failure;
  for (let attempt = 0; attempt < 300 && !failure; attempt++) {
    failure = events.slice(before).find(event => ['turn_error', 'turn_completed'].includes(event.type));
    if (!failure) await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(failure?.type, 'turn_error');
  assert.equal(failure.data.code, 40001);
  assert.match(failure.data.message, /工具组「office-suite」未安装或不可用/u);
});

test('外部 Master 按任务加载的工具组只出现在本轮的 MCP 工具清单里，调用仍需审批', { timeout: 30000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-tool-groups-external-')));
  const listed = [];
  let rejectedCall;
  let waitApproval;
  const fake = {
    id: 'codex',
    name: 'Codex',
    capabilities: {
      canBeMaster: true, canInjectMcp: true, supportsResume: true, supportsApprovals: true,
      supportsStreaming: true, supportsOfficeAndBrowser: true, supportsSteering: true,
    },
    async probe() { return { id: 'codex' }; },
    async run(request, callbacks) {
      const server = request.mcpServers?.[ORCHESTRATOR_MCP_NAME];
      assert.ok(server, '外部 Master 应收到 CreaOne 会话 MCP');
      let sequence = 0;
      const rpc = async (method, params, notification = false) => {
        const response = await fetch(server.url, {
          method: 'POST',
          headers: { Authorization: server.headers.Authorization, 'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', ...(notification ? {} : { id: ++sequence }), method, params }),
          signal: AbortSignal.timeout(10000),
        });
        if (notification) return response;
        const body = await response.json();
        assert.equal(body.error, undefined, JSON.stringify(body.error));
        return body.result;
      };
      await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'tool-groups', version: '1' } });
      await rpc('notifications/initialized', {}, true);
      listed.push((await rpc('tools/list', {})).tools.map(tool => tool.name));
      if (request.input.content === '按需导出') {
        const pending = rpc('tools/call', { name: 'office_export_word', arguments: {
          path: '外部按需报告.docx', title: '按需', sections: [{ paragraphs: ['仍需确认'] }],
        } });
        const approval = await waitApproval();
        await rpcResolveApproval(approval);
        rejectedCall = (await pending).isError === true;
      }
      callbacks.bind('external-thread');
      callbacks.delivered?.();
      callbacks.emit('text_delta', { delta: '完成' });
    },
  };
  let rpcResolveApproval;
  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [fake] });
  t.after(async () => { await runtime.close(); rmSync(home, { recursive: true, force: true }); });
  const { baseUrl, token } = runtime.config;
  const request = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
  })).json();
  rpcResolveApproval = async approval => {
    assert.equal((await request('/approvals/' + approval + '/resolve', 'POST', { decision: 'reject' })).code, 0);
  };
  assert.equal((await request('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath })).code, 0);
  assert.equal((await request('/extensions/plugins/office-suite', 'PATCH', { enabled: false })).code, 0);
  const { data: session } = await request('/sessions', 'POST', {
    workspaceId: 'personal', scene: 'office', permissionMode: 'standard', title: '按需工具',
  });
  const route = '/sessions/' + session.id;
  const turn = async input => {
    const accepted = await request(route + '/messages', 'POST', { harnessId: 'codex', content: '导出', ...input });
    assert.equal(accepted.code, 0, accepted.message);
    for (let attempt = 0; attempt < 300; attempt++) {
      const { data: events } = await request(route + '/events');
      const ended = events.find(event => event.payload.turnId === accepted.data.turnId &&
        ['turn_completed', 'turn_error'].includes(event.type));
      if (ended) {
        assert.equal(ended.type, 'turn_completed', JSON.stringify(ended.payload));
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('轮次未结束');
  };
  waitApproval = async () => {
    for (let attempt = 0; attempt < 300; attempt++) {
      const { data: events } = await request(route + '/events');
      const approval = events.find(event => event.type === 'approval_required' &&
        event.payload.toolName === 'office_export_word');
      if (approval) return approval.payload.approvalId;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('没有出现审批');
  };

  // 全局关闭时，外部 Master 的 MCP 工具清单里没有办公工具。
  await turn({});
  assert.equal(listed[0].some(name => name.startsWith('office_')), false);
  assert.equal(listed[0].includes('read_session_history'), true);
  // 本轮按需加载后出现在清单里；标准权限下调用仍需人工确认，拒绝后不写文件。
  await turn({ content: '按需导出', toolGroups: ['office-suite'] });
  assert.ok(['office_export_word', 'office_export_spreadsheet', 'emit_table_preview'].every(name => listed[1].includes(name)),
    listed[1].join(','));
  assert.equal(rejectedCall, true);
  assert.equal(existsSync(join(home, 'exports', session.id, '外部按需报告.docx')), false);
  // 只对指定它的那一轮生效。
  await turn({});
  assert.equal(listed[2].some(name => name.startsWith('office_')), false);
  // 未安装或不可用的工具组在受理前拒绝，轮次不会开始。
  const rejected = await request(route + '/messages', 'POST', { harnessId: 'codex', content: '导出', toolGroups: ['unknown'] });
  assert.equal(rejected.code, 40001);
});
