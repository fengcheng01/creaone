import assert from 'node:assert/strict';
import test from 'node:test';
import { projectToolResultForBudget } from '../src/runtime/tool-result-projection.ts';

test('窗口压力投影保留工具身份、失败证据和精确只读回查方式', () => {
  const output = {
    type: 'json',
    value: {
      ok: false,
      summary: '项目测试失败',
      output: {
        exitCode: 7,
        stderr: 'AssertionError: missing continuity evidence\n' + 'detail\n'.repeat(400),
        stdout: 'test started\n' + 'passing output\n'.repeat(500),
      },
    },
  };
  const projected = projectToolResultForBudget({
    output,
    toolName: 'run_project_action',
    toolCallId: 'call-verify-7',
    historyLookup: true,
  });
  assert.ok(projected && projected.length < JSON.stringify(output).length);
  assert.match(projected, /tool=run_project_action/u);
  assert.match(projected, /callId=call-verify-7/u);
  assert.match(projected, /exitCode=7/u);
  assert.match(projected, /missing continuity evidence/u);
  assert.match(projected, /read_session_history\(\{"toolCallId":"call-verify-7","includeToolOutput":true\}\)/u);
  assert.match(projected, /不会通过重新执行工具获取/u);
});

test('无历史回查工具时仍不静默丢弃失败与结构化证据', () => {
  const projected = projectToolResultForBudget({
    output: { type: 'json', value: { ok: false, code: 'ENOENT', data: { missing: 'artifact' } } },
    toolName: 'read_file',
    toolCallId: 'call-read-1',
    historyLookup: false,
  });
  assert.ok(projected);
  assert.match(projected, /ok=false/u);
  assert.match(projected, /code=ENOENT/u);
  assert.match(projected, /artifact/u);
  assert.doesNotMatch(projected, /read_session_history/u);
  assert.match(projected, /完整原结果仍保存在既有执行记录中/u);
});

test('技能与历史查询使用来源定位，工具摘要不会升级为完整输出', () => {
  const skill = projectToolResultForBudget({
    toolName: 'load_skill', toolCallId: 'skill-read', historyLookup: true,
    output: { id: 'writing', fingerprint: 'current-version', content: '规范'.repeat(500) },
  });
  assert.match(skill, /load_skill\(\{"skill":"writing"\}\).*current-version/u);
  assert.doesNotMatch(skill, /read_session_history/u);
  const page = projectToolResultForBudget({
    toolName: 'read_session_history', toolCallId: 'lookup', historyLookup: true,
    output: { entries: [{ eventId: 'original', seq: 12, type: 'tool_result', textOffset: 0 }] },
  });
  assert.match(page, /"eventId":"original".*"includeToolOutput":false/u);
  assert.doesNotMatch(page, /"toolCallId"/u);
});

test('缺少稳定调用 ID 时不生成无法定位的投影', () => {
  assert.equal(projectToolResultForBudget({
    output: { type: 'text', value: 'x'.repeat(1_000) },
    toolName: 'run_shell',
    toolCallId: '',
    historyLookup: true,
  }), undefined);
});

test('证据缩短时失败输出优先于大段标准输出，且始终保留只读回查引用', () => {
  const projected = projectToolResultForBudget({
    output: {
      type: 'json',
      value: {
        output: {
          exitCode: 9,
          stdout: 'ordinary-progress\n'.repeat(200),
          stderr: 'critical assertion failure',
        },
      },
    },
    toolName: 'run_shell',
    toolCallId: 'call-failure-9',
    historyLookup: true,
    maxEvidenceChars: 160,
  });
  assert.ok(projected);
  assert.match(projected, /exitCode=9/u);
  assert.match(projected, /critical assertion failure/u);
  assert.match(projected, /callId=call-failure-9/u);
  assert.match(projected, /read_session_history/u);
  assert.match(projected, /不会通过重新执行工具获取/u);
});

test('文件读取投影保留正文证据而不是只留成功摘要', () => {
  const projected = projectToolResultForBudget({
    output: {
      type: 'json',
      value: {
        ok: true,
        summary: '操作完成',
        output: { path: 'evidence.txt', content: 'preserved-file-evidence\nmore detail' },
      },
    },
    toolName: 'read_file',
    toolCallId: 'call-file',
    historyLookup: true,
  });
  assert.ok(projected);
  assert.match(projected, /summary=操作完成/u);
  assert.match(projected, /preserved-file-evidence/u);
  assert.match(projected, /callId=call-file/u);
});

test('证据长度降为零时仍完整保留关键失败字段和原始回查引用', () => {
  const projected = projectToolResultForBudget({
    output: {
      type: 'json',
      value: {
        ok: false,
        code: 'TEST_FAILED',
        failureReason: 'assertion failed',
        summary: '验证失败',
        output: { exitCode: 17, stderr: 'critical stack detail' },
      },
    },
    toolName: 'run_project_action',
    toolCallId: 'call-critical',
    historyLookup: true,
    maxEvidenceChars: 0,
  });
  assert.ok(projected);
  assert.match(projected, /ok=false/u);
  assert.match(projected, /code=TEST_FAILED/u);
  assert.match(projected, /failure=assertion failed/u);
  assert.match(projected, /exitCode=17/u);
  assert.match(projected, /summary=验证失败/u);
  assert.match(projected, /read_session_history/u);
});

test('没有历史回查工具时仍有失败字段与关键输出，不能折叠为空证据', () => {
  const projected = projectToolResultForBudget({
    output: {
      type: 'json',
      value: {
        ok: false,
        code: 'WORKER_FAILED',
        failureReason: 'test command failed',
        summary: '验证失败',
        output: { exitCode: 23, stderr: 'worker assertion failure' },
      },
    },
    toolName: 'run_project_action',
    toolCallId: 'call-worker',
    historyLookup: false,
    maxEvidenceChars: 0,
  });
  assert.ok(projected);
  assert.match(projected, /ok=false/u);
  assert.match(projected, /code=WORKER_FAILED/u);
  assert.match(projected, /failure=test command failed/u);
  assert.match(projected, /exitCode=23/u);
  assert.match(projected, /worker assertion failure/u);
  assert.doesNotMatch(projected, /无可提取的结构化摘要/u);
  assert.doesNotMatch(projected, /read_session_history/u);
});

test('没有回查能力且没有可保留证据时不生成空投影', () => {
  assert.equal(projectToolResultForBudget({
    output: { type: 'json', value: null },
    toolName: 'run_project_action',
    toolCallId: 'call-empty',
    historyLookup: false,
    maxEvidenceChars: 0,
  }), undefined);
});

test('技能分页折叠保留版本、相对路径、页内偏移和可直接执行的续读参数', () => {
  const body = projectToolResultForBudget({
    toolName: 'load_skill', toolCallId: 'skill-page', historyLookup: true, eventId: 'evt-skill-1',
    output: { ok: true, id: 'csv-rules', fingerprint: 'fp-v3', content: '规范'.repeat(900), truncated: true, nextOffset: 1800 },
  });
  assert.ok(body && body.length < 1_200);
  assert.match(body, /skill=csv-rules version=fp-v3 nextOffset=1800/u);
  assert.match(body, /load_skill\(\{"skill":"csv-rules","offset":1800\}\)/u);
  assert.match(body, /"eventId":"evt-skill-1","includeToolOutput":true/u);

  const refPage = projectToolResultForBudget({
    toolName: 'load_skill', toolCallId: 'ref-page', historyLookup: false,
    output: { ok: true, id: 'csv-rules', referencePath: 'references/encoding.md', content: '表头\n'.repeat(800), truncated: true, nextOffset: 960 },
  });
  assert.ok(refPage);
  assert.match(refPage, /path=references\/encoding\.md nextOffset=960/u);
  assert.match(refPage, /load_skill\(\{"skill":"csv-rules","referencePath":"references\/encoding\.md","offset":960\}\)/u);
  assert.doesNotMatch(refPage, /read_session_history/u);
});
