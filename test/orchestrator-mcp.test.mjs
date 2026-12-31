import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { OrchestratorMcpServer } from '../src/runtime/orchestrator-mcp.ts';

test('编排 MCP 支持标准握手、工具调用、会话鉴权和吊销', async t => {
  const calls = [];
  const context = { sessionId: 'session', turnId: 'turn', depth: 0, masterHarness: 'codex' };
  let active = true;
  const hostTools = {
    releaseFastshTurn() {},
    releaseDesktopTurn() {},
    tools: () => [{
      name: 'host_preview',
      description: '宿主能力',
      schema: z.object({}),
      run: async () => ({ host: true }),
    }],
    sharedTools: async () => [{
      name: 'mcp__shared__search',
      description: '共享 MCP',
      inputSchema: { type: 'object', properties: {} },
      run: async () => ({ shared: true }),
    }],
  };
  const server = await new OrchestratorMcpServer({
    listAgents: scope => { calls.push(scope); return [{ id: 'creaone-native' }]; },
    readSessionHistory: (scope, query) => ({ sessionId: scope.sessionId, query }),
  }, scope => active && scope.turnId === 'turn', hostTools).start();
  t.after(() => server.close());
  const token = server.issueSessionToken(context);
  const post = (method, params, bearer = token, id = 1) => fetch(server.url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: method.startsWith('notifications/') ? undefined : id, method, params }),
  });
  assert.throws(() => server.issueSessionToken({ ...context, depth: 1 }), { code: 40301 });
  assert.equal((await post('tools/list', {}, 'invalid')).status, 401);
  const initialize = await post('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal((await initialize.json()).result.serverInfo.name, 'creaone-orchestrator');
  assert.equal((await post('notifications/initialized', {}, token, undefined)).status, 202);
  const listed = await (await post('tools/list', {})).json();
  assert.deepEqual(listed.result.tools.map(tool => tool.name), [
    'list_agents', 'dispatch_task', 'wait_tasks', 'get_task_output', 'cancel_task', 'read_session_history',
    'host_preview', 'mcp__shared__search',
  ]);
  const historyToken = server.issueSessionToken({ ...context, sessionHistoryOnly: true });
  const historyOnly = await (await post('tools/list', {}, historyToken, 2)).json();
  assert.deepEqual(historyOnly.result.tools.map(tool => tool.name), ['read_session_history'],
    '只读历史令牌不得暴露派单、编排或宿主工具');
  const deniedShared = await (await post('tools/call', {
    name: 'mcp__shared__search', arguments: {},
  }, historyToken, 4)).json();
  assert.equal(deniedShared.result.isError, true, '只读历史令牌不得调用共享 MCP 工具');
  const deniedHost = await (await post('tools/call', {
    name: 'host_preview', arguments: {},
  }, historyToken, 5)).json();
  assert.equal(deniedHost.result.isError, true, '只读历史令牌不得调用宿主工具');
  const deniedAgent = await (await post('tools/call', { name: 'list_agents', arguments: {} }, historyToken, 3)).json();
  assert.equal(deniedAgent.result.isError, true);
  const invalid = await (await post('tools/call', { name: 'list_agents', arguments: { extra: true } })).json();
  assert.equal(invalid.result.isError, true);
  const called = await (await post('tools/call', { name: 'list_agents', arguments: {} })).json();
  assert.deepEqual(called.result.structuredContent, { result: [{ id: 'creaone-native' }] });
  assert.equal(calls[0].sessionId, 'session');
  const history = await (await post('tools/call', { name: 'read_session_history', arguments: { fromSeq: 2 } })).json();
  assert.equal(history.result.structuredContent.result.sessionId, 'session');
  assert.equal(history.result.structuredContent.result.query.fromSeq, 2);
  server.revokeSessionToken(historyToken);
  active = false;
  assert.equal((await post('tools/list', {})).status, 401);
  active = true;
  server.revokeSessionToken(token);
  assert.equal((await post('tools/list', {})).status, 401);
});
