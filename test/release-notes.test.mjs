import assert from 'node:assert/strict';
import test from 'node:test';
import { buildReleaseNotes, formatReleaseSubject } from '../scripts/release-notes.mjs';

test('发布日志把约定式提交转成可读中文条目，并跳过版本升级提交', () => {
  assert.equal(formatReleaseSubject('fix(renderer): 暗色主题下模型下拉框跟随主题'),
    '- 修复（renderer）：暗色主题下模型下拉框跟随主题');
  assert.equal(formatReleaseSubject('test: 稳定 Windows 发布门禁的慢机用例'),
    '- 测试：稳定 Windows 发布门禁的慢机用例');
  assert.equal(formatReleaseSubject('feat!: 支持新的更新源'), '- 新增：支持新的更新源');
  assert.equal(formatReleaseSubject('普通提交标题'), '- 普通提交标题');
  assert.equal(formatReleaseSubject('chore(release): 版本升级到 1.3.2'), '');
  assert.equal(formatReleaseSubject('   '), '');
});

test('发布日志去重、空日志兜底，并在条目过多时标注省略数量', () => {
  assert.equal(buildReleaseNotes([]), '- 常规维护与问题修复');
  assert.equal(buildReleaseNotes(['chore(release): 版本升级到 1.3.2']), '- 常规维护与问题修复');
  assert.equal(buildReleaseNotes([
    'chore(release): 版本升级到 1.3.2',
    'fix: 修复问题甲',
    'fix: 修复问题甲',
    'docs: 更新说明',
  ].join('\n').split('\n')), ['- 修复：修复问题甲', '- 文档：更新说明'].join('\n'));

  const many = Array.from({ length: 52 }, (_, index) => 'fix: 修复问题 ' + (index + 1));
  const notes = buildReleaseNotes(many).split('\n');
  assert.equal(notes.length, 51);
  assert.equal(notes.at(-1), '- 以及其他 2 项改动');
});
