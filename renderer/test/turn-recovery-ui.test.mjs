import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildRetrySourceMap, turnErrorCategoryLabel } from '../src/utils/chatUi.ts';
import { projectEventsToChatEntries } from '../src/utils/harness.ts';

test('turnErrorCategoryLabel 为不同错误类别返回清晰中文标题', () => {
  assert.equal(turnErrorCategoryLabel({ outcomeStatus: 'outcome_unknown' }), '结果未知');
  assert.equal(turnErrorCategoryLabel({ errorCategory: 'empty_result' }), '空响应异常');
  assert.equal(turnErrorCategoryLabel({ errorCategory: 'auth' }), '认证失败');
  assert.equal(turnErrorCategoryLabel({ errorCategory: 'quota' }), '额度不足或限流');
  assert.equal(turnErrorCategoryLabel({ errorCategory: 'network' }), '网络异常');
  assert.equal(turnErrorCategoryLabel({ errorCategory: 'model' }), '模型配置异常');
  assert.equal(turnErrorCategoryLabel({ errorCategory: 'api' }), 'API 异常');
  assert.equal(turnErrorCategoryLabel({ errorCategory: 'process' }), '引擎进程异常');
  assert.equal(turnErrorCategoryLabel({ errorCategory: 'context_overflow' }), '上下文超限');
  assert.equal(turnErrorCategoryLabel({}), '执行异常');
});

test('历史事件折叠完整保留 user_message 配置快照与 turn_error 分类/恢复字段', () => {
  const entries = projectEventsToChatEntries([
    {
      id: 'e1',
      sessionId: 's1',
      seq: 1,
      role: 'user',
      type: 'user_message',
      createdAt: '2026-12-28T10:00:00.000Z',
      payload: {
        turnId: 't1',
        content: '检查一下构建脚本',
        harnessId: 'claude-code',
        modelId: 'claude-sonnet-4-5',
        reasoning: 'high',
        scene: 'coding',
      },
    },
    {
      id: 'e2',
      sessionId: 's1',
      seq: 2,
      role: 'system',
      type: 'turn_error',
      createdAt: '2026-12-28T10:00:03.540Z',
      payload: {
        turnId: 't1',
        code: 50001,
        message: '引擎未生成有效回复即结束（引擎报告 num_turns=0），确认未执行任何操作，可直接重试原消息',
        errorCategory: 'empty_result',
        outcomeStatus: 'failed',
        recoveryMode: 'retry_original',
        sideEffectsObserved: false,
        confirmedZeroExecution: true,
        autoRetried: true,
        diagnosticId: 'diag-1',
      },
    },
  ]);

  const user = entries.find(item => item.role === 'user');
  const assistant = entries.find(item => item.role === 'assistant');
  assert.ok(user);
  assert.ok(assistant);
  assert.equal(user.harnessId, 'claude-code');
  assert.equal(user.modelId, 'claude-sonnet-4-5');
  assert.equal(user.reasoningLevel, 'high');
  assert.equal(user.scene, 'coding');

  assert.equal(assistant.content, '');
  assert.equal(assistant.errorCategory, 'empty_result');
  assert.equal(assistant.outcomeStatus, 'failed');
  assert.equal(assistant.recoveryMode, 'retry_original');
  assert.equal(assistant.sideEffectsObserved, false);
  assert.equal(assistant.confirmedZeroExecution, true);
  assert.equal(assistant.autoRetried, true);
  assert.equal(assistant.diagnosticId, 'diag-1');
  assert.equal(assistant.finishReason, undefined);

  const retryMap = buildRetrySourceMap(entries);
  assert.equal(retryMap.get(assistant.id)?.id, user.id);
});
