import assert from 'node:assert/strict';
import test from 'node:test';
import { projectEventsToChatEntries, resolveSubagentStatus } from '../src/utils/harness.ts';

test('P2-1：resolveSubagentStatus 与历史回放统一区分 partial、done、error、interrupted 并兼容旧事件', () => {
  // 新字段优先于通用 ok=true
  assert.equal(resolveSubagentStatus({ ok: true, status: 'partial', incomplete: true }), 'partial');
  assert.equal(resolveSubagentStatus({ ok: true, incomplete: true }), 'partial');
  assert.equal(resolveSubagentStatus({ ok: true, status: 'completed' }), 'done');
  assert.equal(resolveSubagentStatus({ ok: false, status: 'cancelled' }), 'interrupted');
  assert.equal(resolveSubagentStatus({ ok: false, status: 'failed' }), 'error');
  // 旧事件缺省 status / incomplete 时保持兼容
  assert.equal(resolveSubagentStatus({ ok: true }), 'done');
  assert.equal(resolveSubagentStatus({ ok: false }), 'error');

  const events = [
    {
      id: 'e1', sessionId: 's1', seq: 1, role: 'user', type: 'user_message',
      createdAt: '2026-12-31T00:00:00.000Z', payload: { turnId: 't1', content: '调研' },
    },
    {
      id: 'e2', sessionId: 's1', seq: 2, role: 'tool', type: 'subagent_started',
      createdAt: '2026-12-31T00:00:01.000Z',
      payload: { turnId: 't1', subagentId: 'sa-1', role: '调研', task: '检查边界' },
    },
    {
      id: 'e3', sessionId: 's1', seq: 3, role: 'tool', type: 'subagent_completed',
      createdAt: '2026-12-31T00:00:02.000Z',
      payload: {
        turnId: 't1', subagentId: 'sa-1', role: '调研', ok: true,
        status: 'partial', incomplete: true, incompleteReason: '达到上限后未续写',
        summary: '部分结论', durationMs: 1000,
      },
    },
  ];
  const entries = projectEventsToChatEntries(events, {});
  const assistant = entries.find(e => e.role === 'assistant');
  assert.equal(assistant?.subagents?.[0]?.status, 'partial');
  assert.equal(assistant?.subagents?.[0]?.incomplete, true);
  assert.equal(assistant?.subagents?.[0]?.incompleteReason, '达到上限后未续写');
  assert.equal(assistant?.subagents?.[0]?.summary, '部分结论');
});
