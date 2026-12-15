import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSessionHandoffCard,
  resolveHandoffSelection,
  selectedHandoffAttachments,
  selectedHandoffContext,
} from '../src/runtime/harnesses/handoff-card.ts';

const firstId = 'a'.repeat(24);
const secondId = 'b'.repeat(24);

const events = [
  {
    seq: 1,
    type: 'user_message',
    payload: {
      turnId: 'turn-1',
      content: '第一轮请检查需求文档，必须保留 Java 8。',
      attachments: [{
        id: firstId, kind: 'file', name: '需求.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        size: 2_048,
      }],
    },
  },
  { seq: 2, type: 'assistant_message', payload: { turnId: 'turn-1', content: '第一轮结论：先核对接口兼容性。' } },
  {
    seq: 3,
    type: 'user_message',
    payload: {
      turnId: 'turn-2',
      content: '第二轮更新需求文档，补充安装步骤。',
      attachments: [{
        id: secondId, kind: 'file', name: '需求.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        size: 4_096,
      }],
    },
  },
  { seq: 4, type: 'turn_instruction', payload: { turnId: 'turn-2', content: '导出时必须使用 Java 8。' } },
  { seq: 5, type: 'assistant_message', payload: { turnId: 'turn-2', content: '第二轮结论：已完成安装步骤。' } },
  { seq: 6, type: 'user_message', payload: {
    turnId: 'turn-3', content: '旧版消息里的附件。', attachedFiles: ['/Users/private/legacy/需求.docx'],
  } },
];

test('交接卡按来源轮次区分同名附件，不暴露本机路径，也不自动选入附件', () => {
  const card = buildSessionHandoffCard('session-1', 'codex', events, []);
  assert.equal(card.attachments.length, 3);
  assert.deepEqual(card.attachments.map(item => [item.round, item.name, item.seq]), [
    [1, '需求.docx', 1],
    [2, '需求.docx', 3],
    [3, '需求.docx', 6],
  ]);
  assert.notEqual(card.attachments[0].id, card.attachments[1].id);
  assert.notEqual(card.attachments[1].id, card.attachments[2].id);
  assert.deepEqual(card.attachments.map(item => item.attachmentId), [firstId, secondId, undefined]);
  assert.equal(card.excerpts.length, 6);
  assert.equal(card.excerpts.find(item => item.id === 'instruction:4').role, 'user');
  assert.doesNotMatch(JSON.stringify(card), /\/Users\/private/u);
  assert.deepEqual(selectedHandoffAttachments([]), []);
  assert.equal(selectedHandoffContext([]), '');
});

test('明确确认旧附件时校验真实来源，并在卡片中只返回公开元数据', () => {
  const selection = resolveHandoffSelection(events, {
    harnessId: 'codex', kind: 'attachment', sourceSeq: 3, attachmentId: cardAttachmentId(3),
  });
  assert.equal(selection.kind, 'attachment');
  assert.equal(selection.round, 2);
  assert.equal(selection.sourceTurnId, 'turn-2');
  assert.match(selection.label, /第 2 轮 · 需求\.docx/u);
  assert.equal(selection.payload.attachment.id, secondId);
  assert.equal(selection.payload.attachment.path, undefined);

  assert.throws(
    () => resolveHandoffSelection(events, {
      harnessId: 'codex', kind: 'attachment', sourceSeq: 1, attachmentId: cardAttachmentId(3),
    }),
    { code: 40401 },
  );

  const stored = { id: 'selection-1', sessionId: 'session-1', harnessId: 'codex', ...selection, status: 'pending', createdAt: '2026-12-15T00:00:00.000Z' };
  const card = buildSessionHandoffCard('session-1', 'codex', events, [stored]);
  assert.equal(card.pending.length, 1);
  assert.equal('payload' in card.pending[0], false);
  assert.equal(card.pending[0].round, 2);
  assert.deepEqual(selectedHandoffAttachments([stored]), [{
    selectionId: 'selection-1', input: { kind: 'file', id: secondId },
  }]);

  const legacy = resolveHandoffSelection(events, {
    harnessId: 'codex', kind: 'attachment', sourceSeq: 6, attachmentId: cardAttachmentId(6),
  });
  const legacyStored = {
    id: 'selection-legacy', sessionId: 'session-1', harnessId: 'codex',
    ...legacy, status: 'pending', createdAt: '2026-12-15T00:00:00.000Z',
  };
  assert.deepEqual(selectedHandoffAttachments([legacyStored]), [{
    selectionId: 'selection-legacy', input: { kind: 'file', path: '/Users/private/legacy/需求.docx' },
  }]);
});

test('历史摘录必须来自真实原文，并整理为独立上下文块', () => {
  const selection = resolveHandoffSelection(events, {
    harnessId: 'claude-code', kind: 'excerpt', sourceSeq: 4, excerpt: '必须使用 Java 8',
  });
  assert.equal(selection.kind, 'excerpt');
  assert.equal(selection.round, 2);
  assert.equal(selection.payload.role, 'user');

  assert.throws(
    () => resolveHandoffSelection(events, {
      harnessId: 'claude-code', kind: 'excerpt', sourceSeq: 2, excerpt: '模型臆测的不存在内容',
    }),
    { code: 40001 },
  );
  assert.throws(
    () => resolveHandoffSelection(events, {
      harnessId: 'claude-code', kind: 'excerpt', sourceSeq: 999, excerpt: '任意文本',
    }),
    { code: 40401 },
  );

  const stored = {
    id: 'selection-2', sessionId: 'session-1', harnessId: 'claude-code',
    ...selection, status: 'pending', createdAt: '2026-12-15T00:00:00.000Z',
  };
  const context = selectedHandoffContext([stored]);
  assert.match(context, /^\[用户确认交接的历史摘录\]/u);
  assert.match(context, /来自第 2 轮（用户）：\n必须使用 Java 8/u);
  assert.match(context, /当前轮的具体要求仍以下方消息为准/u);
});

function cardAttachmentId(seq) {
  return buildSessionHandoffCard('session-1', 'codex', events, [])
    .attachments.find(item => item.seq === seq).id;
}
