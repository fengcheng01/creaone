import assert from 'node:assert/strict';
import test from 'node:test';
import { formatToolText, toolPageOffsets } from '../../common/tool-text.ts';

test('命令输出保留换行，参数保留嵌套值和空值', () => {
  assert.equal(formatToolText({ stdout: '第一行\n第二行', exitCode: 0 }), 'stdout:\n第一行\n第二行\n\nexitCode: 0');
  const args = { content: '文本', rows: [{ 列: null }] };
  assert.deepEqual(JSON.parse(formatToolText(args)), args);
});

test('分页可还原每个字符，长行和 emoji 不跨页断开', () => {
  for (const text of ['', 'a'.repeat(8192), '1'.repeat(8191) + '🧭'.repeat(9000), '短行\n'.repeat(9000)]) {
    const offsets = toolPageOffsets(text);
    const pages = offsets.map((start, index) => text.slice(start, offsets[index + 1]));
    assert.equal(pages.join(''), text);
    assert.ok(pages.every(page => page.length <= 8192 && page.isWellFormed()));
    if (text.startsWith('短行')) assert.ok(pages.every(page => page.endsWith('\n')));
  }
});
