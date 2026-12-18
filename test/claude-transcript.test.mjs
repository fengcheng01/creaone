import assert from 'node:assert/strict';
import test from 'node:test';
import { isClaudeCodeInternalTranscriptMessage } from '../common/claude-transcript.ts';

const notification = `<task-notification>
<task-id>task-1</task-id>
<tool-use-id>tool-1</tool-use-id>
<output-file>C:\\Temp\\task-1.output</output-file>
<status>completed</status>
<summary>Background command completed</summary>
</task-notification>`;

test('Claude Code 内部任务通知只在正文完全由完整事件包组成时隐藏', () => {
  assert.equal(isClaudeCodeInternalTranscriptMessage(notification), true);
  assert.equal(isClaudeCodeInternalTranscriptMessage(`${notification}\n\n${notification}`), true);
  assert.equal(isClaudeCodeInternalTranscriptMessage(`回复内容\n${notification}`), false);
  assert.equal(isClaudeCodeInternalTranscriptMessage(`示例：\n${notification}`), false);
  assert.equal(isClaudeCodeInternalTranscriptMessage(
    '请解释 <task-notification> 和 <status> 在 Claude Code 调试里的含义',
  ), false);
  assert.equal(isClaudeCodeInternalTranscriptMessage(
    '<task-notification><task-id>task-1</task-id></task-notification>',
  ), false);
  assert.equal(isClaudeCodeInternalTranscriptMessage('<task-notification>'), false);
});
