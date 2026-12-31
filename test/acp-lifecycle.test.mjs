import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { AcpAdapter } from '../src/runtime/harnesses/acp-adapter.ts';

async function waitUntil(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('等待条件超时');
}

function acpFixture({ unfinishedTool = false } = {}) {
  let spawns = 0;
  let killed = 0;
  const spawn = () => {
    spawns += 1;
    const child = new EventEmitter();
    child.pid = undefined;
    child.exitCode = null;
    child.signalCode = null;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {
      killed += 1;
      child.exitCode = 0;
      child.stdout.end();
      child.stderr.end();
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
      return true;
    };
    let buffered = '';
    child.stdin.on('data', chunk => {
      buffered += chunk.toString('utf8');
      for (;;) {
        const newline = buffered.indexOf('\n');
        if (newline < 0) break;
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        const reply = result => child.stdout.write(JSON.stringify({
          jsonrpc: '2.0', id: message.id, result,
        }) + '\n');
        if (message.method === 'initialize') {
          reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
        } else if (message.method === 'session/new' || message.method === 'session/load') {
          reply({ sessionId: 'acp-lifecycle-session' });
        } else if (message.method === 'session/prompt') {
          if (unfinishedTool) {
            child.stdout.write(JSON.stringify({
              jsonrpc: '2.0', method: 'session/update',
              params: {
                sessionId: 'acp-lifecycle-session',
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'background-call',
                  toolName: 'run_command',
                  status: 'pending',
                },
              },
            }) + '\n');
          } else {
            child.stdout.write(JSON.stringify({
              jsonrpc: '2.0', method: 'session/update',
              params: {
                sessionId: 'acp-lifecycle-session',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'ok' },
                },
              },
            }) + '\n');
          }
          reply({ stopReason: 'end_turn' });
        }
      }
    });
    return child;
  };
  return { spawn, counts: () => ({ spawns, killed }) };
}

function request(sessionId, externalSessionId) {
  return {
    sessionId,
    turnId: 'turn-' + sessionId,
    cwd: tmpdir(),
    input: { content: 'continue' },
    signal: new AbortController().signal,
    executablePath: process.execPath,
    depth: 0,
    ...(externalSessionId ? { externalSessionId } : {}),
  };
}

const callbacks = {
  bind() {},
  approve: async () => false,
  emit() {},
};

test('ACP 空闲池不回收显式常驻会话，解除常驻后恢复有界回收', async () => {
  const fixture = acpFixture();
  const adapter = new AcpAdapter(
    { id: 'acp-lifecycle', name: 'ACP Lifecycle', command: 'mock-acp', args: [], envKeys: [] },
    fixture.spawn,
    { idleTimeoutMs: 40, maxIdleConnections: 2 },
  );
  await adapter.run(request('resident-session'), callbacks);
  adapter.setAgentKeepAlive('resident-session', true);
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.deepEqual(fixture.counts(), { spawns: 1, killed: 0 });

  adapter.setAgentKeepAlive('resident-session', false);
  await waitUntil(() => fixture.counts().killed === 1);
  await adapter.close();
});

test('ACP 轮次结束但工具调用尚未完成时不进入空闲复用池', async () => {
  const fixture = acpFixture({ unfinishedTool: true });
  const adapter = new AcpAdapter(
    { id: 'acp-pending', name: 'ACP Pending', command: 'mock-acp', args: [], envKeys: [] },
    fixture.spawn,
    { idleTimeoutMs: 500, maxIdleConnections: 2 },
  );
  await adapter.run(request('pending-session'), callbacks);
  await waitUntil(() => fixture.counts().killed === 1);

  await adapter.run(request('pending-session', 'acp-lifecycle-session'), callbacks);
  assert.deepEqual(fixture.counts(), { spawns: 2, killed: 2 });
  await adapter.close();
});
