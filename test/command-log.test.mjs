import assert from 'node:assert/strict';
import test from 'node:test';
import { TurnCommandLogs } from '../src/runtime/command-log.ts';

const log = Array.from({ length: 400 }, (_, i) => 'ok ' + (i + 1) + ' - test started ' + i);
function output(lines = log) {
  return { stdout: lines.join('\n'), stderr: '', exitCode: 0, timedOut: false, truncated: false, signal: null };
}
function pair(callId, result) {
  const record = { toolCallId: callId, toolName: 'run_shell' };
  return [
    { role: 'assistant', content: [{ type: 'tool-call', ...record, input: { command: 'node --test' } }] },
    { role: 'tool', content: [{ type: 'tool-result', ...record, output: { type: 'json', value: { output: result } } }] },
  ];
}
const ref = text => text.match(/creaone-log:[a-f0-9-]{36}/u)[0];

test('原始命令日志保持完整，折叠副本保留首错、尾部和退出码，按行回查脱敏且仅在本轮有效', () => {
  const store = new TurnCommandLogs();
  const raw = output();
  raw.stdout = raw.stdout.replace(log[180], 'ERROR: token=secret-value\n    at index.js:10')
    .replace(log[200], 'ok 201 - sk-test-HIDDEN');
  raw.exitCode = 1;
  const folded = store.fold('c', 'node --test', raw);
  assert.ok(folded.stdout.length < raw.stdout.length / 2);
  assert.match(folded.stdout, /#181 ERROR:.*\n#182 .*index.js:10/u);
  assert.match(folded.stdout, /#401 ok 400/u);
  assert.doesNotMatch(folded.stdout, /secret-value|sk-test-HIDDEN/u);
  assert.equal(folded.exitCode, 1);
  assert.match(raw.stdout, /secret-value/u);
  const handle = ref(folded.stdout);
  assert.equal(store.read(handle + ':1-1').lines[0].text, log[0]);
  assert.equal(store.read(handle + ':401-401').lines[0].text, log.at(-1));
  const middle = store.read(handle + ':181-202');
  assert.equal(middle.exitCode, 1);
  assert.equal(middle.nextLine, 203);
  assert.doesNotMatch(JSON.stringify(middle), /secret-value|sk-test-HIDDEN/u);
  assert.throws(() => store.read(handle + ':1-81'), /行范围/u);
  assert.throws(() => new TurnCommandLogs().read(handle + ':1-1'), /过期/u);
  store.clear();
  assert.throws(() => store.read(handle + ':1-1'), /过期/u);
});

test('跳过不可回查、未知命令、长行、结构化业务输出和无法安全缩短的错误密集日志', () => {
  const store = new TurnCommandLogs();
  for (const value of [
    { ...output(), truncated: true }, { ...output(), timedOut: true }, { ...output(), exitCode: null },
    output([...log, '{"ok":1}']), output(['x'.repeat(5000)]), output(log.map(line => 'ERROR ' + line)),
    output(['plain business text'.repeat(30)]), output([...log, 'diff --git a/a b/a']),
  ]) assert.equal(store.fold('c', 'npm test', value), value);
  const data = output();
  for (const command of ['cat file', 'npm test && cat data', 'node --test >output', 'node --test; echo bad']) {
    assert.equal(store.fold('c', command, data), data);
  }
});

test('已送达结果稳定复用，真实压力时可降为短引用，保留错误与最近四条，单调用与结果成对归档', () => {
  const store = new TurnCommandLogs();
  const failed = store.fold('x', 'npm test', { ...output([...log, 'ERROR: first']), exitCode: 1 });
  const ok = store.fold('y', 'npm test', output());
  const first = { role: 'user', content: '任务' };
  const latest = [...pair('a', output()), ...pair('b', output())];
  const messages = [first, ...pair('x', failed), ...pair('y', ok), ...latest];
  const json = JSON.stringify(messages);
  store.relieve(messages, () => true);
  assert.equal(JSON.stringify(messages), json);
  store.relieve(messages, () => false);
  const stable = JSON.stringify(messages);
  assert.match(stable, /ERROR: first/u);
  assert.match(stable, /退出码 1/u);
  // #3：保留 tool-call / tool-result 配对结构（长度不变、无连续 assistant），仅替换可归档结果输出。
  assert.equal(messages.length, 9);
  assert.equal(messages[3].role, 'assistant');
  assert.equal(messages[3].content[0].type, 'tool-call');
  assert.equal(messages[4].role, 'tool');
  assert.equal(messages[4].content[0].output.type, 'text');
  assert.match(messages[4].content[0].output.value, /已归档/u);
  assert.equal(store.read(ref(messages[4].content[0].output.value) + ':20-20').lines[0].text, log[19]);
  assert.deepEqual(messages.slice(-4), latest);
  store.relieve(messages, () => false);
  assert.equal(JSON.stringify(messages), stable);
});
