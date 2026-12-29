import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { anthropicToChatCompletionRequest } from '../src/runtime/anthropic-chat-bridge.ts';
import { ContextDeliveryTracker } from '../src/runtime/context-delivery.ts';
import { buildClaudeSharedModelEnvironment } from '../src/runtime/harnesses/claude-code-adapter.ts';
import { startLocalModelRelay } from '../src/runtime/local-model-relay.ts';
import { PromptCacheDiagnosticsStore } from '../src/runtime/prompt-cache-diagnostics.ts';
import { TaskBudgetLedger } from '../src/runtime/task-budget.ts';
import { compareSimulatedPrefix, inspectOutboundSegments, startMockModelUpstream } from './helpers/mock-model-upstream.mjs';

/**
 * 解析离线测试可用的 Claude Code 二进制：
 * - 优先使用显式环境变量 CREAONE_TEST_CLAUDE_BIN 或 CLAUDE_CODE_TEST_BIN（显式指定但不存在时直接返回 undefined）；
 * - 否则按当前用户目录探测常见缓存路径（兼容 macOS/Linux/Windows）；缺失时返回 undefined 以跳过真实 CLI 用例。
 */
function resolveTestClaudeBinary() {
  const explicit = process.env.CREAONE_TEST_CLAUDE_BIN?.trim() || process.env.CLAUDE_CODE_TEST_BIN?.trim();
  if (explicit) {
    return existsSync(explicit) ? explicit : undefined;
  }
  const cacheRoots = [
    join(homedir(), '.cache', 'magpie', 'claude-code'),
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'magpie', 'claude-code') : '',
  ].filter(Boolean);
  const candidates = process.platform === 'win32'
    ? ['claude.exe', 'claude.cmd', 'claude']
    : ['claude'];
  for (const root of cacheRoots) {
    if (!existsSync(root)) continue;
    let versions = [];
    try {
      versions = readdirSync(root).sort().reverse();
    } catch {
      continue;
    }
    for (const version of versions) {
      for (const name of candidates) {
        const fullPath = join(root, version, name);
        if (existsSync(fullPath)) return fullPath;
      }
    }
  }
  return undefined;
}

const TEST_CLAUDE_BIN = resolveTestClaudeBinary();
const CLAUDE_SKIP_REASON = TEST_CLAUDE_BIN
  ? false
  : '未找到可用的测试 Claude Code 二进制（可通过 CREAONE_TEST_CLAUDE_BIN 指定）';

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

test('验收3c：真实 Claude Code CLI 离线经 Relay 桥接多轮调用保持工具与前缀稳定', { skip: CLAUDE_SKIP_REASON, timeout: 45_000 }, async t => {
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
  }, { ...process.env, CLAUDE_CONFIG_DIR: cfgDir, HOME: cfgDir, USERPROFILE: cfgDir });

  async function invokeClaude(prompt, resume) {
    const args = [
      '-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose',
      '--include-partial-messages', '--permission-mode', 'default',
      '--setting-sources', '', '--strict-mcp-config', '--settings', settingsPath,
      '--tools', 'Read,Glob,Grep', '--model', 'bridge-test',
    ];
    if (resume) args.push('--resume', resume);
    const child = spawn(TEST_CLAUDE_BIN, args, { cwd: workDir, env, stdio: ['pipe', 'pipe', 'pipe'] });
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

test('验收3d：真实 Claude Code CLI 多轮返工离线回归（原生会话复用+前缀稳定+增量投递+预算1:1精准计量）', { skip: CLAUDE_SKIP_REASON, timeout: 60_000 }, async t => {
  // 注意：本测试验证的是本地模拟上游下的真实出站前缀稳定率与会话/预算一致性，
  // 真实厂商线上的 KV Cache 命中率仍需另行小额预算实测。
  const workDir = mkdtempSync(join(tmpdir(), 'creaone-cc-rework-ws-'));
  const cfgDir = mkdtempSync(join(tmpdir(), 'creaone-cc-rework-cfg-'));
  writeFileSync(join(workDir, 'service.ts'), 'export function sum(a: number, b: number) { return a + b; }\n');
  const settingsPath = join(cfgDir, 'settings.json');
  writeFileSync(settingsPath, JSON.stringify({
    disableAllHooks: true,
    preferredNotifChannel: 'notifications_disabled',
    permissions: { ask: [], deny: ['Bash', 'Write', 'Edit'] },
  }));

  let step = 0;
  const up = await startMockModelUpstream({
    handler(_record, _req, res) {
      const n = step++;
      // 每轮第 1 次请求触发 Read 工具调用，第 2 次请求返回终态文本
      const wantTool = n % 2 === 0;
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      if (wantTool) {
        res.write(`data: ${JSON.stringify({ id: `rw-${n}`, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `rw_call_${n}`, type: 'function', function: { name: 'Read', arguments: JSON.stringify({ file_path: join(workDir, 'service.ts') }) } }] }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: `rw-${n}`, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 2000 + n * 150, completion_tokens: 25, total_tokens: 2025 + n * 150, prompt_tokens_details: { cached_tokens: n > 0 ? 1800 : 0 } } })}\n\n`);
      } else {
        res.write(`data: ${JSON.stringify({ id: `rw-${n}`, choices: [{ index: 0, delta: { role: 'assistant', content: `rework-done-${n}` }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: `rw-${n}`, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 2200 + n * 150, completion_tokens: 15, total_tokens: 2215 + n * 150, prompt_tokens_details: { cached_tokens: 1950 } } })}\n\n`);
      }
      res.end('data: [DONE]\n\n');
      return true;
    },
  });

  const prefixStore = new PromptCacheDiagnosticsStore();
  const ledger = new TaskBudgetLedger({ prefixStore });
  const deliveryTracker = new ContextDeliveryTracker();
  const logicalTaskId = 'cc-real-rework-3rounds';
  ledger.ensureTask(
    { logicalTaskId, kind: 'workflow', modelId: 'bridge-rework', phase: 'implementing' },
    { maxGenerationRequests: 20, maxTotalInputTokens: 500_000, maxUncachedInputTokens: 500_000 },
  );
  const relay = await startLocalModelRelay();
  t.after(async () => {
    await relay.close();
    await up.close();
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(cfgDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const lease = relay.issue({
    connectionId: 'cc-rework', revision: 'r1',
    protocol: 'anthropic-messages', upstreamProtocol: 'openai-chat-completions',
    baseUrl: up.baseUrl, apiKey: 'sk-fake-secret', authMode: 'bearer', modelId: 'bridge-rework',
    prefixDiagnostics: prefixStore,
    budgetLedger: ledger,
    budgetContext: { logicalTaskId, phase: 'implementing', modelId: 'bridge-rework', harnessId: 'claude-code', modelSource: 'creaone' },
  });
  const env = buildClaudeSharedModelEnvironment({
    baseUrl: lease.baseUrl, token: lease.token, protocol: 'anthropic-messages',
    modelId: 'bridge-rework', identity: lease.identity, expiresAt: lease.expiresAt,
  }, { ...process.env, CLAUDE_CONFIG_DIR: cfgDir, HOME: cfgDir, USERPROFILE: cfgDir });

  async function invokeClaude(prompt, resume) {
    const args = [
      '-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose',
      '--include-partial-messages', '--permission-mode', 'default',
      '--setting-sources', '', '--strict-mcp-config', '--settings', settingsPath,
      '--tools', 'Read,Glob,Grep', '--model', 'bridge-rework',
    ];
    if (resume) args.push('--resume', resume);
    const child = spawn(TEST_CLAUDE_BIN, args, { cwd: workDir, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let sessionId = '';
    const rl = createInterface({ input: child.stdout });
    child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null, session_id: '' }) + '\n');
    const timer = setTimeout(() => child.kill('SIGKILL'), 25_000);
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

  const baseBlocks = [
    { key: 'requirement', content: '需求：完善 service.ts 的 sum 函数并保持类型严格。' + '约束详情；'.repeat(40) },
    { key: 'plan_context', content: '规划：只修改 service.ts 并核对返回值边界。' + '规划条目；'.repeat(40) },
    { key: 'attachments', content: '附件：service.ts 初始源码说明。' + '说明条目；'.repeat(30) },
  ];
  const scopeBase = {
    scopeKey: 'worker:real-cli-rework:unified',
    sessionId: 'sess-real-cli-rework',
    harnessId: 'claude-code',
    requireExternalSessionMatch: true,
    routeId: lease.identity,
    permissionCap: '',
    cwd: workDir,
    compactionCursor: 0,
  };

  // 第 1 轮：初始实现
  const plan1 = deliveryTracker.planDelivery({ ...scopeBase, externalSessionId: undefined }, baseBlocks);
  assert.equal(plan1.toDeliver.length, 3);
  const sid1 = await invokeClaude(`${plan1.toDeliver.map(b => b.content).join('\n')}\n请读取 service.ts 并确认初始实现`);
  assert.ok(sid1, '第 1 轮应返回真实原生会话 ID');
  deliveryTracker.commitDelivery(plan1, sid1);

  // 第 2 轮：一轮返工（复用 sid1 + 仅投递增量审测意见）
  const reworkBlocks2 = [...baseBlocks, { key: 'review_1', content: '审测意见1：请再次读取 service.ts 检查参数类型。' }];
  const plan2 = deliveryTracker.planDelivery({ ...scopeBase, externalSessionId: sid1 }, reworkBlocks2);
  assert.equal(plan2.rebuilt, false);
  assert.ok(plan2.skippedKeys.length >= 2, `返工轮应跳过未变化基础块，实测 ${plan2.skippedKeys.length}`);
  assert.ok(plan2.savedBytes > 0);
  const sid2 = await invokeClaude(plan2.toDeliver.map(b => b.content).join('\n'), sid1);
  assert.equal(sid2, sid1, '一轮返工必须复用同一原生会话 ID');
  deliveryTracker.commitDelivery(plan2, sid2);

  // 第 3 轮：二轮返工（继续复用 sid1 + 仅投递增量审测意见2）
  const reworkBlocks3 = [...reworkBlocks2, { key: 'review_2', content: '审测意见2：请再次读取 service.ts 给出最终确认。' }];
  const plan3 = deliveryTracker.planDelivery({ ...scopeBase, externalSessionId: sid2 }, reworkBlocks3);
  assert.equal(plan3.rebuilt, false);
  assert.ok(plan3.skippedKeys.length >= 3, `二轮返工应跳过全部未变化块，实测 ${plan3.skippedKeys.length}`);
  assert.ok(plan3.savedBytes > 0);
  const sid3 = await invokeClaude(plan3.toDeliver.map(b => b.content).join('\n'), sid2);
  assert.equal(sid3, sid1, '二轮返工必须继续复用同一原生会话 ID');
  deliveryTracker.commitDelivery(plan3, sid3);

  // 校验上游真实请求与前缀/工具 schema 稳定性
  assert.ok(up.requests.length >= 6, `3 轮多轮返工应至少产生 6 次真实上游请求，实测 ${up.requests.length}`);
  const firstOutbound = up.requests[0];
  const firstToolSchema = JSON.stringify(firstOutbound.body.tools ?? []);
  for (const r of up.requests.slice(1)) {
    assert.equal(r.body.messages[0].content, firstOutbound.body.messages[0].content, '首条 system 必须跨全部 3 轮字节一致');
    assert.equal(JSON.stringify(r.body.tools ?? []), firstToolSchema, '工具 schema 必须跨全部 3 轮字节一致');
  }

  const diags = prefixStore.list(logicalTaskId);
  assert.equal(diags.length, up.requests.length);
  for (const d of diags.slice(1)) {
    assert.equal(d.firstDiffSegment, 'append_only', `后续请求前缀必须仅追加，实测 ${d.firstDiffSegment}`);
    assert.equal(d.hasCacheControl, false, 'Chat Completions 上游不得收到专有 cache_control');
    assert.ok(d.simulatedPrefixRatio >= 90, `离线模拟前缀稳定率应 >=90%，实测 ${d.simulatedPrefixRatio}%`);
  }

  // 校验统一账本与真实上游请求数 1:1 严格一致，无重复计量
  const snap = ledger.snapshot(logicalTaskId);
  assert.equal(snap.used.generationRequests, up.requests.length, `账本请求数 ${snap.used.generationRequests} 必须与真实上游请求数 ${up.requests.length} 严格一致`);
  assert.ok(snap.used.totalInputTokens > 0);
});
