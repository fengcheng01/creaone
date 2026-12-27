import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_FALLBACK_TITLE, deriveFallbackSessionTitle, sanitizeSessionTitle,
  shouldUseDeterministicSessionTitle,
} from '../src/runtime/session-title.ts';

test('sanitizeSessionTitle 先去尾部标点再剥引号，「标题」。不残留右引号', () => {
  assert.equal(sanitizeSessionTitle('「修复登录」。'), '修复登录');
  assert.equal(sanitizeSessionTitle('「修复登录。」'), '修复登录');
  assert.equal(sanitizeSessionTitle('"修复登录 bug"。'), '修复登录 bug');
  assert.equal(sanitizeSessionTitle('修复登录 bug」'), '修复登录 bug');
  assert.equal(sanitizeSessionTitle('修复登录\n  遮挡  。'), '修复登录 遮挡');
  assert.equal(sanitizeSessionTitle('超长标题'.repeat(30)).length, 80);
});

test('deriveFallbackSessionTitle 提取首行或首句，多行提示词不混入正文', () => {
  // 多行需求：仅取首行（ISS-3 回归用例）
  assert.equal(deriveFallbackSessionTitle('## 修复登录 bug\n\n更多说明与细节', ''), '修复登录 bug');
  assert.equal(deriveFallbackSessionTitle('# 修复底部遮挡与模型上下文窗口', ''), '修复底部遮挡与模型上下文窗口');
  // 首句提取：句号/分号后不混入
  assert.equal(deriveFallbackSessionTitle('修复登录问题。还有性能优化。', ''), '修复登录问题');
  // 列表符、代码块标记与强调标记剥离
  assert.equal(deriveFallbackSessionTitle('- **补齐** `context-window` 解析\n- 第二项', ''), '补齐 context-window 解析');
  // 超出 32 字截断并追加省略号
  const long = deriveFallbackSessionTitle('修复对话框底部非全屏遮挡问题并同步模型上下文窗口来源展示与手动覆盖能力', '');
  assert.equal([...long].length, 33);
  assert.ok(long.endsWith('…'));
  // 空需求回退语义化标题，严禁回退为「新会话」
  assert.equal(deriveFallbackSessionTitle('', '附件分析'), '附件分析');
  assert.equal(deriveFallbackSessionTitle('   \n ``` \n ', '工作区代码审测'), '工作区代码审测');
  assert.equal(deriveFallbackSessionTitle('', ''), DEFAULT_FALLBACK_TITLE);
  assert.notEqual(deriveFallbackSessionTitle('', ''), '新会话');
  assert.notEqual(deriveFallbackSessionTitle('', '新会话'), '新会话');
});

test('简短单行需求确定性生成标题，长文本和多行请求才调用辅助模型', () => {
  assert.equal(shouldUseDeterministicSessionTitle('你好'), true);
  assert.equal(shouldUseDeterministicSessionTitle('修复登录问题。还有性能优化。'), true);
  assert.equal(shouldUseDeterministicSessionTitle('', '附件分析'), true);
  assert.equal(shouldUseDeterministicSessionTitle(
    '请分析这次跨平台迁移中多个模块的兼容性、并发边界、失败恢复与回归验证范围'), false);
  assert.equal(shouldUseDeterministicSessionTitle(
    '请分析这次跨平台迁移中多个模块的兼容性、并发边界、失败恢复与回归验证范围', '协同编排任务'), false);
  assert.equal(shouldUseDeterministicSessionTitle('第一行\n第二行'), false);
});
