import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { anthropicToChatCompletionRequest } from '../src/runtime/anthropic-chat-bridge.ts';
import { buildClaudeSharedModelEnvironment } from '../src/runtime/harnesses/claude-code-adapter.ts';
import { startLocalModelRelay } from '../src/runtime/local-model-relay.ts';
import { PromptCacheDiagnosticsStore } from '../src/runtime/prompt-cache-diagnostics.ts';
import { compareSimulatedPrefix, inspectOutboundSegments, startMockModelUpstream } from './helpers/mock-model-upstream.mjs';

const CACHED_CLAUDE_BIN = '/Users/tangh/.cache/magpie/claude-code/2.1.337/claude';

test('验收3a：Anthropic→Chat 桥接保持首部 system 稳定，动态 system 保留原位且 schema 键序稳定', () => {
  const staticSys = 'STATIC_SYSTEM_' + 'S'.repeat(16_000);
  const bigHistory = 'HISTORY_' + 'H'.repeat(24_000);
  const req1 = anthropicToChatCompletionRequest({
    model: 'mimo-v2.6-flash',
    system: [{ type: 'text', text: staticSys, cache_control: { type: 'ephemeral' } }],
    tools: [{
      name: 'read_file',
      description: '读取文件',
      input_schema: { type: 'object', properties: { b: { type: 'number' }, a: { type: 'string' } }, required: ['a'] },
    }],
    messages: [
      { role: 'user', content: bigHistory },
      { role: 'assistant', content: '已完成第一步分析。' },
    ],
  }, 'mimo-v2.6-flash');

  const req2 = anthropicToChatCompletionRequest({
    model: 'mimo-v2.6-flash',
    system: [{ type: 'text', text: staticSys, cache_control: { type: 'ephemeral' } }],
    tools: [{
      name: 'read_file',
      description: '读取文件',
      // 故意打乱 schema 键序验证规范化稳定性
      input_schema: { required: ['a'], properties: { a: { type: 'string' }, b: { type: 'number' } }, type: 'object' },
    }],
    messages: [
      { role: 'user', content: bigHistory },
      { role: 'assistant', content: '已完成第一步分析。' },
      { role: 'system', content: [{ type: 'text', text: '<system-reminder>当前时间 16:30，工作区有变动</system-reminder>', cache_control: { type: 'ephemeral' } }] },
      { role: 'user', content: '请继续下一步' },
    ],
  }, 'mimo-v2.6-flash');

  // 绝不透传 Anthropic 专有 cache_control 到 Chat Completions 上游
  assert.equal(JSON.stringify(req2).includes('cache_control'), false);
  // 首条 system 完全一致，未被动态提醒污染
  assert.equal(req1.messages[0].role, 'system');
  assert.equal(req2.messages[0].role, 'system');
  assert.equal(req1.messages[0].content, req2.messages[0].content);
  // 动态 system 保留在原位（index 3），维持角色语义与顺序
  assert.equal(req2.messages[3].role, 'system');
  assert.match(req2.messages[3].content, /system-reminder/u);

  const s1 = inspectOutboundSegments('openai-chat-completions', req1);
  const s2 = inspectOutboundSegments('openai-chat-completions', req2);
  const cmp = compareSimulatedPrefix(s1, s2);
  assert.equal(cmp.firstDiffSegment, 'append_only', '动态提醒应仅追加在尾部，不破坏既有前缀');
  assert.ok(cmp.simulatedPrefixRatio !== null && cmp.simulatedPrefixRatio > 99, `模拟前缀稳定率应 >99%，实测 ${cmp.simulatedPrefixRatio}%`);
});

test('验收3b：工具调用与 tool_result 配对在桥接转换后完整保留', () => {
  const translated = anthropicToChatCompletionRequest({
    model: 'deepseek-flash',
    system: '系统规则',
    messages: [
      { role: 'user', content: '读取 README' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: { path: 'README.md' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: '# CreaOne' }] },
      { role: 'system', content: [{ type: 'text', text: '<system-reminder>文件检查完成</system-reminder>' }] },
      { role: 'user', content: '总结一下' },
    ],
  }, 'deepseek-flash');
  assert.deepEqual(translated.messages.map(m => m.role), ['system', 'user', 'assistant', 'tool', 'system', 'user']);
  assert.equal(translated.messages[2].tool_calls[0].id, 'tu_1');
  assert.equal(translated.messages[3].tool_call_id, 'tu_1');
});

test('验收3c：真实 Claude Code 2.1.337 CLI 离线经 Relay 桥接多轮调用保持工具与前缀稳定', { skip: !existsSync(CACHED_CLAUDE_BIN), timeout: 45_000 }, async t => {
  const workDir = mkdtempSync(join(tmpdir(), 'creaone-cc-prefix-ws-'));
  const cfgDir = mkdtempSync(join(tmpdir(), 'creaone-cc-prefix-cfg-'));
  writeFileSync(join(workDir, 'sample.txt'), 'creaone-real-cli-cache-check\n');
  const settingsPath = join(cfgDir, 'settings.json');
  writeFileSync(settingsPath, JSON.stringify({
    disableAllHooks: true,
    preferredNotifChannel: 'notifications_disabled',
    permissions: { ask: [], deny: ['Bash', 'Write', 'Edit'] },
  }));

  let step = 0;
  const up = await startMockModelUpstream({
    handler(record, _req, res) {
      const n = step++;
      const wantTool = n === 0 || n === 2;
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      if (wantTool) {
        res.write(`data: ${JSON.stringify({ id: `c-${n}`, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `call_${n}`, type: 'function', function: { name: 'Read', arguments: JSON.stringify({ file_path: join(workDir, 'sample.txt') }) } }] }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: `c-${n}`, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1500 + n * 100, completion_tokens: 20, total_tokens: 1520 + n * 100, prompt_tokens_details: { cached_tokens: n > 0 ? 1200 : 0 } } })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({ id: `c-${n}`, choices: [{ index: 0, delta: { role: 'assistant', content: `ok-${n}` }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: `c-${n}`, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1700 + n * 100, completion_tokens: 10, total_tokens: 1710 + n * 100, prompt_tokens_details: { cached_tokens: 1400 } } })}\n\n`);
      }
      res.end('data: [DONE]\n\n');
      return true;
    },
  });
  const prefixStore = new PromptCacheDiagnosticsStore();
  const relay = await startLocalModelRelay();
  t.after(async () => {
    await relay.close();
    await up.close();
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(cfgDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const lease = relay.issue({
    connectionId: 'cc-real', revision: 'r1',
    protocol: 'anthropic-messages', upstreamProtocol: 'openai-chat-completions',
    baseUrl: up.baseUrl, apiKey: 'sk-fake-secret', authMode: 'bearer', modelId: 'bridge-test',
    prefixDiagnostics: prefixStore,
    budgetContext: { logicalTaskId: 'cc-real-prefix', phase: 'main', modelId: 'bridge-test' },
  });
  const env = buildClaudeSharedModelEnvironment({
    baseUrl: lease.baseUrl, token: lease.token, protocol: 'anthropic-messages',
    modelId: 'bridge-test', identity: lease.identity, expiresAt: lease.expiresAt,
  }, { ...process.env, CLAUDE_CONFIG_DIR: cfgDir, HOME: cfgDir });

  async function invokeClaude(prompt, resume) {
    const args = [
      '-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose',
      '--include-partial-messages', '--permission-mode', 'default',
      '--setting-sources', '', '--strict-mcp-config', '--settings', settingsPath,
      '--tools', 'Read,Glob,Grep', '--model', 'bridge-test',
    ];
    if (resume) args.push('--resume', resume);
    const child = spawn(CACHED_CLAUDE_BIN, args, { cwd: workDir, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let sessionId = '';
    const rl = createInterface({ input: child.stdout });
    child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null, session_id: '' }) + '\n');
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    try {
      for await (const line of rl) {
        if (!line.trim()) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.session_id) sessionId = ev.session_id;
        if (ev.type === 'result') break;
      }
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise(resolve => {
          child.once('close', resolve);
          child.kill('SIGTERM');
          setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 1_000).unref();
        });
      }
    }
    return sessionId;
  }

  const sid = await invokeClaude('请读取 sample.txt 并简短回复');
  await invokeClaude('请再读取 sample.txt 确认', sid);

  const diags = prefixStore.list('cc-real-prefix');
  assert.ok(diags.length >= 4, `真实 CLI 应至少发出 4 次请求，实测 ${diags.length}`);
  for (const d of diags.slice(1)) {
    assert.equal(d.firstDiffSegment, 'append_only', `后续请求前缀必须仅追加，实测 ${d.firstDiffSegment}`);
    assert.equal(d.hasCacheControl, false, 'Chat Completions 上游不得收到专有 cache_control');
    assert.ok(d.simulatedPrefixRatio >= 95, `模拟前缀稳定率应 >=95%，实测 ${d.simulatedPrefixRatio}%`);
  }
  // 验证真实首条 system 跨全部后续请求字节一致，且后续动态 system 消息保留在原位未被合并进 messages[0]
  const firstOutbound = up.requests[0];
  const systemIndices = firstOutbound.body.messages
    .map((m, idx) => (m.role === 'system' ? idx : -1))
    .filter(idx => idx >= 0);
  assert.equal(firstOutbound.body.messages[0].role, 'system');
  assert.ok(systemIndices.length >= 2, `真实 CLI 的 messages 内动态 system 应保留在原位而非并入 messages[0]，实测 indices=${JSON.stringify(systemIndices)}`);
  for (const r of up.requests.slice(1)) {
    assert.equal(r.body.messages[0].content, firstOutbound.body.messages[0].content, '首条 system 内容必须跨轮字节一致');
  }
});
