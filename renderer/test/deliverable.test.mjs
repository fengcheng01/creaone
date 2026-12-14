import assert from 'node:assert/strict';
import test from 'node:test';
import { deliverablePath } from '../src/utils/deliverable.ts';

test('将完整的文件名、路径和编码后的 Markdown 目标识别为产物', () => {
  for (const file of ['installer\\BS工具集_10.0.11-dev_x64-setup.exe', './报告.pdf', 'C:\\项目\\发布 1.zip', '/tmp/demo/example.bin', 'README.md']) {
    assert.equal(deliverablePath(file), file);
  }
  assert.equal(deliverablePath('reports/%E8%A1%A8%201.xlsx', true), 'reports/表 1.xlsx');
  for (const text of ['https://example.com/a.zip', '//example.com/a.txt', 'v2.0.1', 'git diff -- file.ts', 'window.location', 'a\nb.txt', 'a/../x.txt', 'file:///tmp/a.pdf', 'value = a.json']) {
    assert.equal(deliverablePath(text), undefined);
  }
  assert.equal(deliverablePath('%2e%2e/test.png', true), undefined);
});
