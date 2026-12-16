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

const codeMessage = [
  '已完成两处修改。',
  '',
  '> 引用 `src/OrderService.java:42–44`',
  '```java',
  'int total = order.total();',
  'return total;',
  '```',
  '',
  '> 引用 `renderer/src/App.tsx:7`',
  '````tsx',
  'const fence = "```";',
  'return <div>{fence}</div>;',
  '````',
  '',
  '```ts',
  '> 引用 `src/NotARealQuote.ts:1`',
  '```',
].join('\n');

const codeEvents = [
  { seq: 1, type: 'user_message', payload: { turnId: 'turn-1', content: '请检查这两处实现。' } },
  { seq: 2, type: 'assistant_message', payload: { turnId: 'turn-1', content: codeMessage } },
  {
    seq: 3,
    type: 'user_message',
    payload: {
      turnId: 'turn-2',
      content: '继续核对输入校验。\n\n> 引用 `src/UserInput.java:10`\n```java\nreturn input.trim();\n```',
    },
  },
];

test('交接卡从真实历史消息提取代码引用，忽略普通代码块里的伪引用', () => {
  const card = buildSessionHandoffCard('session-1', 'codex', codeEvents, []);
  assert.deepEqual(card.codeReferences.map(item => [
    item.round, item.role, item.reference, item.language,
  ]), [
    [1, 'assistant', 'src/OrderService.java:42–44', 'java'],
    [1, 'assistant', 'renderer/src/App.tsx:7', 'tsx'],
    [2, 'user', 'src/UserInput.java:10', 'java'],
  ]);
  assert.equal(new Set(card.codeReferences.map(item => item.id)).size, 3);
  assert.match(card.codeReferences[1].excerpt, /const fence = "```";/u);
  assert.doesNotMatch(JSON.stringify(card.codeReferences), /NotARealQuote|\/Users\//u);
});

test('代码引用确认只接受真实历史中的候选，并按预算上下文格式交给目标引擎', () => {
  const card = buildSessionHandoffCard('session-1', 'codex', codeEvents, []);
  const candidate = card.codeReferences[1];
  const selection = resolveHandoffSelection(codeEvents, {
    harnessId: 'claude-code', kind: 'code', sourceSeq: candidate.seq, referenceId: candidate.id,
  });
  assert.equal(selection.kind, 'code');
  assert.equal(selection.round, 1);
  assert.equal(selection.sourceTurnId, 'turn-1');
  assert.match(selection.label, /第 1 轮 · 助手代码引用/u);
  assert.equal(selection.payload.reference, 'renderer/src/App.tsx:7');
  assert.equal(selection.payload.role, 'assistant');

  assert.throws(
    () => resolveHandoffSelection(codeEvents, {
      harnessId: 'claude-code', kind: 'code', sourceSeq: 2, referenceId: 'code:2:999',
    }),
    { code: 40401 },
  );
  assert.throws(
    () => resolveHandoffSelection(codeEvents, {
      harnessId: 'claude-code', kind: 'code', sourceSeq: 3, referenceId: candidate.id,
    }),
    { code: 40401 },
  );

  const stored = {
    id: 'selection-code', sessionId: 'session-1', harnessId: 'claude-code',
    ...selection, status: 'pending', createdAt: '2026-12-15T00:00:00.000Z',
  };
  const context = selectedHandoffContext([stored]);
  assert.match(context, /^\[用户确认交接的代码引用\]/u);
  assert.match(context, /来自第 1 轮（助手）· `renderer\/src\/App\.tsx:7`：/u);
  assert.match(context, /````tsx\nconst fence = "```";/u);
  assert.match(context, /不会自动重传整份文件/u);
  assert.doesNotMatch(context, /OrderService\.java/u);
});

test('超长代码摘录按上限保留前缀，并明确标记截断', () => {
  const longCode = 'x'.repeat(4_120);
  const longEvents = [
    { seq: 1, type: 'user_message', payload: { turnId: 'turn-long', content: '查看长片段。' } },
    {
      seq: 2,
      type: 'assistant_message',
      payload: {
        turnId: 'turn-long',
        content: '> 引用 `src/Long.java:1–2`\n```java\n' + longCode + '\n```',
      },
    },
  ];
  const card = buildSessionHandoffCard('session-1', 'codex', longEvents, []);
  assert.equal(card.codeReferences.length, 1);
  assert.equal(card.codeReferences[0].excerpt.length, 4_000);
  assert.equal(card.codeReferences[0].fullLength, 4_120);
  assert.equal(card.codeReferences[0].truncated, true);

  const selection = resolveHandoffSelection(longEvents, {
    harnessId: 'codex', kind: 'code', sourceSeq: 2, referenceId: card.codeReferences[0].id,
  });
  const stored = {
    id: 'selection-long', sessionId: 'session-1', harnessId: 'codex',
    ...selection, status: 'pending', createdAt: '2026-12-15T00:00:00.000Z',
  };
  assert.match(selectedHandoffContext([stored]), /摘录已截断，仅交接以上内容/u);
});

test('用户确认的摘录与代码引用在发送前同样完成完整字段脱敏', () => {
  const selections = [
    {
      id: 'excerpt-secret', sessionId: 'session-1', harnessId: 'claude-code',
      kind: 'excerpt', sourceSeq: 1, round: 1, label: '摘录',
      preview: '', status: 'pending', createdAt: '2026-12-16T00:00:00.000Z',
      payload: { role: 'user', excerpt: '配置 password=manual-secret-value 后执行' },
    },
    {
      id: 'code-secret', sessionId: 'session-1', harnessId: 'claude-code',
      kind: 'code', sourceSeq: 2, round: 1, label: '代码引用',
      preview: '', status: 'pending', createdAt: '2026-12-16T00:00:00.000Z',
      payload: {
        role: 'assistant', reference: 'src/Auth.java:7', path: 'src/Auth.java',
        startLine: 7, endLine: 7, excerpt: 'String token = "code-secret-value";',
        fullLength: 39, truncated: false,
      },
    },
  ];
  const context = selectedHandoffContext(selections);
  assert.match(context, /\[用户确认交接的历史摘录\]/u);
  assert.match(context, /\[用户确认交接的代码引用\]/u);
  assert.doesNotMatch(context, /manual-secret-value|code-secret-value/u);
});

test('默认摘录只提交原文切片，长度边界与表情符号不会混入展示省略号', () => {
  const cardFor = content => buildSessionHandoffCard('session-1', 'claude-code', [
    { seq: 1, type: 'user_message', payload: { turnId: 'turn-1', content } },
  ], []);

  const exact = cardFor('a'.repeat(4_000)).excerpts[0];
  assert.equal(exact.content.length, 4_000);
  assert.equal(exact.truncated, false);

  const over = cardFor('b'.repeat(4_001)).excerpts[0];
  assert.equal(over.content.length, 4_000);
  assert.equal(over.truncated, true);
  assert.equal(over.content.endsWith('…'), false);
  const selection = resolveHandoffSelection([
    { seq: 1, type: 'user_message', payload: { turnId: 'turn-1', content: 'b'.repeat(4_001) } },
  ], {
    harnessId: 'claude-code', kind: 'excerpt', sourceSeq: 1, excerpt: over.content,
  });
  assert.equal(selection.kind, 'excerpt');
  assert.equal(selection.payload.excerpt, 'b'.repeat(4_000));

  const source = 'c'.repeat(3_999) + '😀' + '尾';
  const emoji = cardFor(source).excerpts[0];
  assert.equal(emoji.truncated, true);
  assert.equal(emoji.content, 'c'.repeat(3_999));
  assert.equal(/[\ud800-\udbff](?![\udc00-\udfff])/u.test(emoji.content), false);
  assert.doesNotThrow(() => resolveHandoffSelection([
    { seq: 1, type: 'user_message', payload: { turnId: 'turn-1', content: source } },
  ], {
    harnessId: 'claude-code', kind: 'excerpt', sourceSeq: 1, excerpt: emoji.content,
  }));
});

test('纯编排会话的每次报告各自成轮，并带来源运行名称与可确认的代码引用', () => {
  const origins = [
    { runId: 'run-a', turnId: 'wf-turn-1', name: '全栈闭环' },
    { runId: 'run-b', turnId: 'wf-turn-2', name: '仅前端' },
    { runId: 'run-c', turnId: 'wf-turn-3', name: '仅审测修复' },
  ];
  const workflowEvents = [
    { seq: 1, type: 'assistant_message', payload: {
      turnId: 'wf-turn-1', sourceKind: 'workflow', workflowRunId: 'run-a',
      content: '## 编排总结\n\n> 引用 `src/A.java:12`\n```java\nclass A {}\n```',
    } },
    { seq: 2, type: 'assistant_message', payload: {
      turnId: 'wf-turn-2', sourceKind: 'workflow', workflowRunId: 'run-b', content: '仅前端编排完成。',
    } },
    // 旧数据只有 turnId，没有显式 sourceKind/workflowRunId。
    { seq: 3, type: 'assistant_message', payload: { turnId: 'wf-turn-3', content: '仅审测修复完成。' } },
  ];
  const card = buildSessionHandoffCard('session-1', 'codex', workflowEvents, [], origins);
  assert.deepEqual(card.excerpts.map(item => [item.round, item.sourceRunId, item.sourceLabel]), [
    [1, 'run-a', '编排「全栈闭环」'],
    [2, 'run-b', '编排「仅前端」'],
    [3, 'run-c', '编排「仅审测修复」'],
  ]);
  assert.equal(card.codeReferences.length, 1);
  assert.equal(card.codeReferences[0].round, 1);
  assert.equal(card.codeReferences[0].sourceRunId, 'run-a');
  assert.equal(card.codeReferences[0].sourceLabel, '编排「全栈闭环」');

  const excerpt = resolveHandoffSelection(workflowEvents, {
    harnessId: 'claude-code', kind: 'excerpt', sourceSeq: 3, excerpt: '仅审测修复完成。',
  }, origins);
  assert.equal(excerpt.round, 3);
  assert.equal(excerpt.payload.workflowRunId, 'run-c');
  assert.match(excerpt.label, /第 3 轮 · 编排「仅审测修复」摘录/u);

  const code = resolveHandoffSelection(workflowEvents, {
    harnessId: 'claude-code', kind: 'code', sourceSeq: 1, referenceId: card.codeReferences[0].id,
  }, origins);
  assert.equal(code.round, 1);
  assert.equal(code.payload.workflowRunId, 'run-a');
  assert.match(code.label, /编排「全栈闭环」代码引用/u);
});

test('普通对话之后的纯编排报告不沿用上一条助手回复的轮次', () => {
  const origins = [{ runId: 'run-1', turnId: 'wf-turn-1', name: '全栈闭环' }];
  const mixed = [
    { seq: 1, type: 'user_message', payload: { turnId: 'turn-1', content: '先讨论方案。' } },
    { seq: 2, type: 'assistant_message', payload: { turnId: 'turn-1', content: '讨论结论。' } },
    { seq: 3, type: 'assistant_message', payload: { turnId: 'wf-turn-1', content: '编排完成总结。' } },
  ];
  const card = buildSessionHandoffCard('session-1', 'codex', mixed, [], origins);
  assert.deepEqual(card.excerpts.map(item => [item.round, item.sourceLabel ?? item.role]), [
    [1, 'user'], [1, 'assistant'], [2, '编排「全栈闭环」'],
  ]);
});

test('纯编排输入附件按来源运行展示，确认后可还原为原附件引用', () => {
  const uploadedId = 'a'.repeat(24);
  const origins = [{
    runId: 'run-files', turnId: 'wf-files', name: '全栈闭环', prompt: '按附件实现功能',
    attachments: [
      { source: 'uploaded', kind: 'file', name: '需求.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        size: 2_048, id: uploadedId, sha256: 'x' },
      { source: 'workspace', kind: 'file', name: 'docs/spec.md', mime: 'text/markdown', size: 128,
        path: 'docs/spec.md', sha256: 'y' },
    ],
  }];
  const workflowEvents = [{
    seq: 1, type: 'assistant_message',
    payload: { turnId: 'wf-files', sourceKind: 'workflow', workflowRunId: 'run-files', content: '编排完成。' },
  }];
  const card = buildSessionHandoffCard('session-1', 'codex', workflowEvents, [], origins);
  assert.equal(card.attachments.length, 2);
  assert.deepEqual(card.attachments.map(item => [item.round, item.name, item.sourceRunId, item.sourceLabel]), [
    [1, '需求.docx', 'run-files', '编排「全栈闭环」'],
    [1, 'spec.md', 'run-files', '编排「全栈闭环」'],
  ]);

  const uploaded = resolveHandoffSelection(workflowEvents, {
    harnessId: 'claude-code', kind: 'attachment', sourceSeq: 1, attachmentId: card.attachments[0].id,
  }, origins);
  assert.equal(uploaded.kind, 'attachment');
  assert.equal(uploaded.round, 1);
  assert.equal(uploaded.payload.workflowRunId, 'run-files');
  assert.equal(uploaded.payload.attachment.id, uploadedId);
  assert.match(uploaded.label, /编排「全栈闭环」附件「需求\.docx」/u);
  const storedUploaded = {
    id: 'selection-file', sessionId: 'session-1', harnessId: 'claude-code',
    ...uploaded, status: 'pending', createdAt: '2026-12-16T00:00:00.000Z',
  };
  assert.deepEqual(selectedHandoffAttachments([storedUploaded]), [
    { selectionId: 'selection-file', input: { kind: 'file', id: uploadedId } },
  ]);

  const workspace = resolveHandoffSelection(workflowEvents, {
    harnessId: 'claude-code', kind: 'attachment', sourceSeq: 1, attachmentId: card.attachments[1].id,
  }, origins);
  assert.equal(workspace.payload.attachment.path, 'docs/spec.md');
  assert.equal(workspace.payload.attachment.id, '');
});

function cardAttachmentId(seq) {
  return buildSessionHandoffCard('session-1', 'codex', events, [])
    .attachments.find(item => item.seq === seq).id;
}
