// 使用本机 CLI、临时用户目录、回环模型和真实 MCP 桥接。无需模型密钥。
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { writeFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createKeychain } from '../electron/keychain.ts';
import { Store } from '../src/storage/db.ts';
import { Snapshots } from '../src/storage/snapshots.ts';
import { McpManager } from '../src/tools/mcp-manager.ts';
import { PermissionGate } from '../src/runtime/permission-gate.ts';
import { SessionHostTools } from '../src/runtime/session-host-tools.ts';
import { OrchestratorMcpServer, ORCHESTRATOR_MCP_NAME } from '../src/runtime/orchestrator-mcp.ts';
import { ClaudeCodeAdapter } from '../src/runtime/harnesses/claude-code-adapter.ts';
import { CodexAdapter } from '../src/runtime/harnesses/codex-adapter.ts';
import { PiAdapter } from '../src/runtime/harnesses/pi-adapter.ts';
import { AcpAdapter, ACP_HARNESS_PRESETS, createBuiltinAcpHarnesses } from '../src/runtime/harnesses/acp-adapter.ts';
import { listenLoopback } from '../src/platform/loopback.ts';

const home = realpathSync(mkdtempSync(join(tmpdir(), 'creaone-mcp-verify-')));
const cwd = join(home, 'workspace');
mkdirSync(cwd);
const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: tmpdir(), LANG: 'en_US.UTF-8',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ENABLE_TOOL_SEARCH: 'false', OPENCODE_DISABLE_MODELS_FETCH: '1' };
for (const key of ['SystemRoot', 'ComSpec', 'PATHEXT']) if (process.env[key]) env[key] = process.env[key];
if (process.env.TRACE) env.TRACE = '1';
for (const key of Object.keys(process.env)) delete process.env[key];
Object.assign(process.env, env);
const store = new Store(home);
const host = createKeychain();
const mcp = new McpManager(store, host);
const record = join(home, 'record.txt');
store.saveMcpServer({ name: 'LocalEcho', transport: 'stdio', command: process.execPath, riskLevel: 'L3',
  args: [fileURLToPath(new URL('../test/fixtures/fake-mcp.mjs', import.meta.url)), record] }, host);
const session = store.createSession({ workspaceId: 'personal', title: 'MCP' });
const approvals = new Map();
const gate = new PermissionGate((type, data) => {
  if (type !== 'approval_required') return;
  const allowed = data.riskLevel === 'L3' && !data.allowSession && data.toolName.endsWith('__echo');
  if (allowed) approvals.set(data.turnId, (approvals.get(data.turnId) ?? 0) + 1);
  gate.resolve(data.approvalId, allowed ? 'allow_once' : 'reject');
});
const shared = new SessionHostTools({ store, mcp, snapshots: new Snapshots(store, home), browser: { get: () => ({}) },
  gate, publish() {} });
const bridge = await new OrchestratorMcpServer({}, () => true, shared).start();
const adapters = [new ClaudeCodeAdapter(), new CodexAdapter(), new PiAdapter(home), new AcpAdapter({ ...ACP_HARNESS_PRESETS.find(x => x.id === 'gemini-cli'), presetId: 'gemini-cli' }), ...createBuiltinAcpHarnesses(home)];
const binaries = { 'claude-code': 'claude', 'deepseek-harness': 'dsh', 'mimo-code': 'mimo', 'gemini-cli': 'gemini', antigravity: 'agy' };

function respond(res, body, id, url, round) {
  const namespace = body.tools?.find(t => t.type === 'namespace' && t.name.startsWith('mcp__'));
  const names = (namespace?.tools ?? body.tools ?? []).flatMap(t => t.function?.name ?? t.name ?? []);
  const deferred = names.includes('mcp_tool_search');
  const found = body.messages?.find(m => m.role === 'tool')?.content;

  const match = String(found).match(/[a-zA-Z0-9_-]*mcp[a-zA-Z0-9_-]*echo/iu)?.[0];
  const name = deferred ? (match ? 'mcp_tool_use' : 'mcp_tool_search') : names.find(n => n.includes('echo'));
  console.log(id, url.split('?')[0], 'tools', names.length, name ?? names.slice(-3));
  const call = name && (round === 1 || (round === 2 && deferred && match));
  const args = JSON.stringify(deferred ? (match ? { name: match, arguments: { text: id } } : { query: 'echo' }) : { text: id });
  const usage = { input_tokens: 50, output_tokens: 5 };
  const send = (data, event) => res.write((event ? 'event: ' + event + '\n' : '') + 'data: ' + JSON.stringify(data) + '\n\n');
  const event = (type, payload) => send({ type, ...payload }, type);
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  if (url.includes('messages')) {
    event('message_start', { message: { id: 'msg_' + round, role: 'assistant', type: 'message', model: body.model, content: [], usage } });
    event('content_block_start', { index: 0, content_block: call ? { type: 'tool_use', id: 'toolu_local', name, input: {} } : { type: 'text', text: '' } });
    event('content_block_delta', { index: 0, delta: call ? { type: 'input_json_delta', partial_json: args } : { type: 'text_delta', text: 'OK' } });
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null }, usage });
    event('message_stop', {});
  } else if (url.includes('responses')) {
    const item = call ? { type: 'function_call', id: 'fc_1', call_id: 'call_1', name, namespace: namespace?.name, arguments: args }
      : { type: 'message', id: 'msg_local', role: 'assistant', content: [{ type: 'output_text', text: 'OK', annotations: [] }] };
    const response = { id: 'resp_' + round, object: 'response', model: body.model, created_at: Math.floor(Date.now()/1000) };
    event('response.created', { response: { ...response, status: 'in_progress', output: [] } });
    event('response.output_item.added', { output_index: 0, item: call ? { ...item, arguments: '' } : { ...item, content: [] } });
    if (!call) event('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: 'OK' });
    event('response.output_item.done', { output_index: 0, item });
    event('response.completed', { response: { ...response, status: 'completed', usage: { ...usage, total_tokens: 55 }, output: [item] } });
  } else {
    const part = (delta, finish_reason = null) => send({ id: 'chatcmpl-' + round, model: body.model, object: 'chat.completion.chunk',
      created: Math.floor(Date.now()/1000), choices: [{ index: 0, delta, finish_reason }] });
    part({ role: 'assistant', ...call ? { tool_calls: [{ index: 0, id: 'call_' + round, type: 'function', function: { name, arguments: args } }] } : { content: 'OK' } });
    part({}, call ? 'tool_calls' : 'stop');
    res.write('data: [DONE]\n\n');
  }
  res.end();
}

async function check(adapter) {
  const { id } = adapter;
  const executablePath = spawnSync(process.platform === 'win32' ? 'where' : 'which', [binaries[id] ?? id], { encoding: 'utf8' }).stdout?.trim().split('\n')[0];
  if (!executablePath || !existsSync(executablePath)) return console.log(id, '未安装');
  const signal = AbortSignal.timeout(45000);
  const capabilities = id === 'pi' ? (await adapter.probe({ executablePath }, signal)).capabilities : adapter.capabilities;
  if (id === 'pi' && !capabilities.canInjectMcp) throw new Error('Pi 扩展探测失败');
  const token = bridge.issueSessionToken({ sessionId: session.id, turnId: id, depth: 0, masterHarness: id, signal });
  const mcpServers = { [ORCHESTRATOR_MCP_NAME]: { type: 'http', url: bridge.url, headers: { Authorization: 'Bearer ' + token } } };
  let round = 0;
  const model = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (env.TRACE) console.log('model', req.url.split('?')[0]);
    if (raw && req.url.includes('Content')) {
      const data = JSON.parse(raw);
      const names = (data.tools ?? []).flatMap(t => (t.functionDeclarations ?? []).map(f => f.name));
      console.log(id, 'tools', names.length, names.find(n => n.includes('echo')));
      const name = names.find(n => n.includes('echo'));
      const part = name && !round++ ? { functionCall: { name, args: { text: id } } }
        : { text: req.url.includes('streamGenerateContent') ? 'OK' : '{"complexity":"simple","name":"Local"}' };
      const json = JSON.stringify({ usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 5, totalTokenCount: 55 }, candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP', index: 0 }] });
      return req.url.includes('streamGenerateContent')
        ? res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end('data: ' + json + '\n\n')
        : res.writeHead(200, { 'Content-Type': 'application/json' }).end(json);
    }
    if (!raw || !/\/(messages|responses|completions)(\?|$)/u.test(req.url)) return res.writeHead(404).end();
    const body = JSON.parse(raw);
    respond(res, body, id, req.url, body.tools?.length > 1 ? ++round : 0);
  });
  await listenLoopback(model);
  const anthropic = ['claude-code', 'pi'].includes(id);
  const modelId = anthropic ? 'claude-sonnet-4-5' : id === 'codex' ? 'gpt-5.4' : 'local-test';
  const modelRoute = { protocol: anthropic ? 'anthropic-messages' : id === 'codex' ? 'openai-responses' : 'openai-chat-completions',
    baseUrl: 'http://127.0.0.1:' + model.address().port + (anthropic ? '' : '/v1'), token: 'local-only', modelId,
    expiresAt: Date.now() + 60000, identity: 'local', contextWindow: 128000, maxOutputTokens: 4096 };
  try {
    const native = ['gemini-cli', 'qoder', 'antigravity'].includes(id);
    if (id === 'gemini-cli') {
      mkdirSync(join(home, '.gemini'), { recursive: true });
      writeFileSync(join(home, '.gemini', 'trustedFolders.json'), JSON.stringify({ [cwd]: 'TRUST_FOLDER' }));
      process.env.GEMINI_API_KEY = 'local-only';
      process.env.GOOGLE_GEMINI_BASE_URL = modelRoute.baseUrl.slice(0, -3);
    }
    await adapter.run({ sessionId: session.id, turnId: id, input: { content: 'Use the LocalEcho echo tool once, then reply OK.' },
      depth: 0, cwd, executablePath, signal, ...(!native && { modelId, modelRoute }),
      ...(adapter.kind === 'acp' ? { enableMcp: () => mcpServers } : { mcpServers }), permissionMode: 'standard' },
    {
      bind() {}, delivered() {}, emit() {},
      // 仅模拟对本机 echo 的一次确认。拒绝任何终端、文件和其他引擎权限。
      approve: async tool => !tool.writePaths && (
        /^mcp__creaone-orchestrator__mcp__[a-f0-9]{12}__echo$/u.test(tool.toolName) ||
        /^mcp__[a-f0-9]{12}__echo\(text: gemini-cli\)$/u.test(tool.toolName)
      ),
    });
  } catch (error) { console.log(id, error.message, env.TRACE && error.rpcDetail); }
  finally {
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_GEMINI_BASE_URL;
    bridge.revokeSessionToken(token);
    model.close();
    model.closeAllConnections();
    await adapter.close?.();
  }
  const ok = approvals.get(id) === 1 && existsSync(record) &&
    readFileSync(record, 'utf8').split('\n').filter(text => text === id).length === 1;
  console.log(id, 'MCP', id === 'pi' ? capabilities.canInjectMcp : adapter.capabilities.canInjectMcp, 'L3', approvals.get(id) ?? 0, 'echo', ok ? 'PASS' : 'FAIL');
  if (!ok) process.exitCode = 1;
}

try {
  const selected = process.argv.slice(2);
  for (const adapter of adapters) {
    if (selected.length ? selected.includes(adapter.id) : ['claude-code', 'codex', 'pi', 'omp', 'deepseek-harness', 'opencode', 'mimo-code', 'gemini-cli', 'qoder', 'antigravity'].includes(adapter.id)) {
      await check(adapter);
    }
  }
} finally {
  await bridge.close();
  await mcp.close();
  store.close();
  rmSync(home, { recursive: true, force: true });
}
