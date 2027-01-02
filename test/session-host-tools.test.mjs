import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import { ORCHESTRATOR_MCP_NAME } from '../src/runtime/orchestrator-mcp.ts';
import { BrowserManager } from '../src/runtime/browser-manager.ts';
import { PermissionGate } from '../src/runtime/permission-gate.ts';
import { SessionHostTools } from '../src/runtime/session-host-tools.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { Store } from '../src/storage/db.ts';
import { Snapshots } from '../src/storage/snapshots.ts';
import { memoryBrowser } from './fixtures/browser-bridge.mjs';

test('外部引擎通过会话 MCP 直接导出 Word 并使用工作浏览器', { timeout: 30000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-host-tools-')));
  const browserBridge = memoryBrowser();
  let toolNames = [];
  let exported;
  const fake = {
    id: 'codex',
    name: 'Codex',
    capabilities: {
      canBeMaster: true,
      canInjectMcp: true,
      supportsResume: true,
      supportsApprovals: true,
      supportsStreaming: true,
      supportsOfficeAndBrowser: true,
      supportsSteering: true,
    },
    async probe() { return { id: 'codex' }; },
    async run(request, callbacks) {
      assert.match(request.systemAppend, /优先使用 CreaOne 工作浏览器/u);
      assert.equal(request.input.content, '导出报告并查看网页');
      const server = request.mcpServers?.[ORCHESTRATOR_MCP_NAME];
      assert.ok(server, '外部 Master 应收到 CreaOne 会话 MCP');
      let sequence = 0;
      const rpc = async (method, params, notification = false) => {
        const response = await fetch(server.url, {
          method: 'POST',
          headers: {
            Authorization: server.headers.Authorization,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            ...(notification ? {} : { id: ++sequence }),
            method,
            params,
          }),
          signal: AbortSignal.timeout(10000),
        });
        if (notification) return response;
        const body = await response.json();
        assert.equal(body.error, undefined, JSON.stringify(body.error));
        return body.result;
      };
      await rpc('initialize', {
        protocolVersion: '2025-03-26', capabilities: {},
        clientInfo: { name: 'creaone-external-test', version: '1' },
      });
      await rpc('notifications/initialized', {}, true);
      const listed = await rpc('tools/list', {});
      toolNames = listed.tools.map(tool => tool.name);
      assert.ok(toolNames.includes('office_export_word'));
      assert.ok(toolNames.includes('office_export_spreadsheet'));
      assert.ok(toolNames.includes('browser_open'));
      assert.ok(toolNames.includes('browser_observe'));

      const call = async (name, args) => {
        const result = await rpc('tools/call', { name, arguments: args });
        assert.notEqual(result.isError, true, JSON.stringify(result.content));
        return result.structuredContent?.result;
      };
      exported = await call('office_export_word', {
        path: '外部报告.docx',
        title: '外部报告',
        sections: [{ heading: '摘要', paragraphs: ['来自外部编码引擎'] }],
      });
      const opened = await call('browser_open', { url: 'https://example.test/project' });
      assert.equal(opened.url, 'https://example.test/project');
      const observed = await call('browser_observe', {});
      assert.equal(observed.isOpen, true);
      assert.ok(observed.observationId);
      callbacks.bind('external-thread');
      callbacks.delivered?.();
      callbacks.emit('text_delta', { delta: '已完成办公导出和网页观察' });
    },
  };
  const runtime = await startRuntime({
    host: { ...createKeychain(), browser: browserBridge },
    home,
    externalHarnesses: [fake],
  });
  t.after(async () => {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });
  const { baseUrl, token } = runtime.config;
  const api = async (path, method = 'GET', body) => {
    const result = await (await fetch(baseUrl + path, {
      method,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    })).json();
    assert.equal(result.code, 0, result.message);
    return result.data;
  };
  await api('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath });
  const session = await api('/sessions', 'POST', {
    workspaceId: 'personal', scene: 'office', permissionMode: 'full', title: '外部引擎办公',
  });
  const route = '/sessions/' + session.id;
  const updated = await api(route, 'PATCH', { preferWorkBrowser: true });
  assert.equal(updated.preferWorkBrowser, true);
  const started = await api(route + '/messages', 'POST', { harnessId: 'codex', content: '导出报告并查看网页' });
  let terminal;
  for (let attempt = 0; attempt < 100; attempt++) {
    const events = await api(route + '/events');
    terminal = events.find(event => event.payload.turnId === started.turnId &&
      ['turn_completed', 'turn_error'].includes(event.type));
    if (terminal) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(terminal?.type, 'turn_completed', JSON.stringify(terminal));
  assert.ok(existsSync(exported.filePath));
  assert.ok(exported.filePath.startsWith(join(home, 'exports', session.id)));
  const files = await api(route + '/files');
  assert.ok(files.files.some(file => file.path === '外部报告.docx'));
  const events = await api(route + '/events');
  assert.ok(events.some(event => event.type === 'snapshot_created' &&
    event.payload.turnId === started.turnId && event.payload.snapshot.filePath === exported.filePath));
  assert.ok(events.some(event => event.type === 'browser_state_updated' && event.payload.url === 'https://example.test/project'));
  const source = events.filter(event => event.type === 'tool_result' && event.payload.toolName === 'creaone_work_browser_trace');
  assert.deepEqual(source.map(event => event.payload.summary), ['browser_open · 执行成功', 'browser_observe · 执行成功']);
  assert.ok(source.every(event => event.payload.turnId === started.turnId &&
    event.payload.mcp?.source === 'work_browser' &&
    event.payload.callId.startsWith('creaone-work-browser:') && event.payload.output === null));
});

test('外部引擎的办公与浏览器工具遵守审批和插件开关', { timeout: 10000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-host-tools-permission-')));
  const store = new Store(home);
  const snapshots = new Snapshots(store, home);
  const published = [];
  const publish = (type, data) => published.push({ type, data });
  const browser = new BrowserManager(store, publish, memoryBrowser());
  t.after(async () => {
    await browser.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });

  const session = store.createSession({
    workspaceId: 'personal', scene: 'office', permissionMode: 'standard', title: '外部工具权限',
  });
  const approvals = [];
  const gate = new PermissionGate((type, data) => approvals.push({ type, data }), 0);
  const hostTools = new SessionHostTools({ store, snapshots, browser, gate, publish });
  const context = {
    sessionId: session.id, turnId: 'turn', masterHarness: 'codex', depth: 0,
    signal: new AbortController().signal,
  };
  const names = hostTools.tools(context).map(tool => tool.name);
  assert.ok(names.includes('office_export_word'));
  assert.ok(names.includes('browser_open'));
  assert.ok(names.includes('browser_observe'));

  const exportWord = hostTools.tools(context).find(tool => tool.name === 'office_export_word');
  const exporting = exportWord.run({
    path: '需审批报告.docx', title: '审批回归', sections: [{ paragraphs: ['标准模式仍需确认'] }],
  });
  const pending = approvals.find(event => event.type === 'approval_required');
  assert.equal(pending?.data.toolName, 'office_export_word');
  assert.equal(existsSync(join(home, 'exports', session.id, '需审批报告.docx')), false);
  gate.resolve(pending.data.approvalId, 'allow_once');
  const exported = await exporting;
  assert.ok(existsSync(exported.filePath));
  assert.ok(published.some(event => event.type === 'snapshot_created' &&
    event.data.snapshot.filePath === exported.filePath));

  store.togglePlugin('office-suite', false);
  assert.ok(!hostTools.tools(context).some(tool => tool.name.startsWith('office_') || tool.name === 'emit_table_preview'));
  store.togglePlugin('work-browser', false);
  assert.ok(!hostTools.tools(context).some(tool => tool.name.startsWith('browser_')));
});

test('宿主工具审批共用同轮拒绝事实：被拒的操作在同轮直接拒绝并登记到父轮次，新一轮不受影响', { timeout: 10_000 }, async t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-host-tools-denial-')));
  const store = new Store(home);
  const snapshots = new Snapshots(store, home);
  const browser = new BrowserManager(store, () => {}, memoryBrowser());
  t.after(async () => {
    await browser.close();
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
  const session = store.createSession({ workspaceId: 'personal', scene: 'office', permissionMode: 'standard', title: '宿主工具拒绝' });
  const approvals = [];
  const gate = new PermissionGate((type, data) => { if (type === 'approval_required') approvals.push(data); }, 0);
  const denied = new Set();
  const key = (sessionId, turnId, fingerprint) => sessionId + '/' + turnId + '/' + fingerprint;
  const hostTools = new SessionHostTools({ store, snapshots, browser, gate, publish: () => {}, denials: {
    wasDeniedInTurn: (sessionId, turnId, fingerprint) => denied.has(key(sessionId, turnId, fingerprint)),
    noteDeniedOperation: (sessionId, turnId, fingerprint) => { denied.add(key(sessionId, turnId, fingerprint)); },
  } });
  const context = { sessionId: session.id, turnId: 'parent-turn', masterHarness: 'codex', depth: 1,
    signal: new AbortController().signal };
  const exportWord = (ctx, path, title = '拒绝回归') => hostTools.tools(ctx).find(tool => tool.name === 'office_export_word')
    .run({ path, title, sections: [{ paragraphs: ['正文'] }] });
  const exported = path => join(home, 'exports', session.id, path);

  const first = exportWord(context, '被拒报告.docx');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(approvals.length, 1);
  gate.resolve(approvals[0].approvalId, 'reject');
  await assert.rejects(first, /用户拒绝了该操作/u);
  assert.equal(denied.size, 1, '人工拒绝按父轮次登记');
  assert.equal([...denied][0].startsWith(session.id + '/parent-turn/'), true, 'Worker 的宿主工具审批按父轮次登记');
  // 同一轮次内换个标题重试同一个目标文件：直接拒绝，不再弹审批。
  await assert.rejects(exportWord(context, '被拒报告.docx', '换个标题'), /用户已在同轮拒绝过该操作/u);
  assert.equal(approvals.length, 1, '等价操作不再弹第二次审批');
  assert.equal(existsSync(exported('被拒报告.docx')), false);
  // 新一轮不受上一轮拒绝影响，照常进入审批。
  const nextTurn = { ...context, turnId: 'next-turn' };
  const again = exportWord(nextTurn, '被拒报告.docx');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(approvals.length, 2);
  gate.resolve(approvals[1].approvalId, 'allow_once');
  assert.ok(existsSync((await again).filePath));
});
