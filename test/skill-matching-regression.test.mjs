import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MOTION_ANIMATION_PLUGIN_ID,
  UI_DESIGN_PLUGIN_ID,
  matchesSkillIntent,
  resolveSkillPrompt,
} from '../src/runtime/skill-prompt.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const uiManifest = JSON.parse(readFileSync(join(repoRoot, 'assets/builtin/plugins/ui-design-craft/plugin.json'), 'utf8'));
const motionManifest = JSON.parse(readFileSync(join(repoRoot, 'assets/builtin/plugins/motion-animation-craft/plugin.json'), 'utf8'));
const officeManifest = JSON.parse(readFileSync(join(repoRoot, 'assets/builtin/plugins/office-craft/plugin.json'), 'utf8'));

function toSkill(pluginId, manifestSkill) {
  return {
    id: `${pluginId}:${manifestSkill.id}`,
    pluginId,
    source: 'builtin',
    scene: manifestSkill.scene,
    name: manifestSkill.name,
    description: manifestSkill.description,
    installPath: null,
    contentMd: `# ${manifestSkill.name}\n测试正文-${manifestSkill.id}`,
    enabled: true,
    always: false,
    match: manifestSkill.match,
  };
}

const uiSkill = toSkill(UI_DESIGN_PLUGIN_ID, uiManifest.skills[0]);
const motionSkill = toSkill(MOTION_ANIMATION_PLUGIN_ID, motionManifest.skills[0]);
const officeSkills = officeManifest.skills.map(item => toSkill('office-craft', item));
const allSkills = [uiSkill, motionSkill, ...officeSkills];
const allEnabled = new Set([UI_DESIGN_PLUGIN_ID, MOTION_ANIMATION_PLUGIN_ID, 'office-craft']);

test('UI Skill 不再误匹配 Word、PPT、Excel 排版与报告润色任务', () => {
  const negativeCases = [
    '帮我优化这份 Word 文档的排版，不要修改文字、数据和图片内容',
    '仅优化排版，报告.docx 原文不变',
    '这份季度报告排版有点乱，请帮我调整样式优化和图表位置',
    '帮我美化这个 PPT 演示文稿，排版更专业一点，去 AI 味',
    '把报告.pptx 每一页的排版和字体统一一下',
    '帮我做 Excel 图表和样式优化，保留原有公式',
    '电子表格工作簿的样式精修与排版',
    '帮我给这份报告润色一下，去 AI 味',
    '公文排版调整，严格按照红头格式要求',
    '论文排版：统一行距和图题样式',
    'format this docx file typography cleanly',
  ];
  for (const text of negativeCases) {
    assert.equal(matchesSkillIntent(uiSkill, text), false, `UI Skill 不应误匹配：${text}`);
  }
});

test('UI Skill 对明确的 Web/桌面界面与组件精修任务仍正常匹配', () => {
  const positiveCases = [
    '重构这个设置页面的布局和视觉样式',
    '优化这个弹窗的间距和视觉层次',
    '请审查 UI 的配色和可访问性',
    '帮我做一个登录页面，去 AI 味',
    '设计这个 React 组件的界面排版',
    '网页排版太挤了，帮我优化一下 dashboard 样式',
    'redesign the settings page UI',
    'review this UI accessibility',
  ];
  for (const text of positiveCases) {
    assert.equal(matchesSkillIntent(uiSkill, text), true, `UI Skill 应正常匹配：${text}`);
  }
});

test('办公与浏览器操作渐进加载：普通对话仅注稳定轻量目录，绝不自动注入无关正文', () => {
  const docxRes = resolveSkillPrompt({
    skills: allSkills, enabledPluginIds: allEnabled, scene: 'office', projectRoot: null,
    userText: '帮我对这份 Word 文档仅优化排版，禁止修改文字、数据和图片内容',
  });
  assert.deepEqual(docxRes.includedIds, []);
  assert.ok(docxRes.catalogIds.includes('office-craft:office-docx-layout'));
  assert.doesNotMatch(docxRes.prompt, /测试正文-/u);

  const browserNegatives = [
    '通过本机 Microsoft Edge 新建标签页、访问 https://example.com/、读取实际页面标题及一级标题',
    '打开设置页读取当前代理配置内容',
    '点击现有按钮进入详情页并读取表格',
    '网页采集列表页数据',
    '电脑操作读取表格内容',
  ];
  for (const text of browserNegatives) {
    assert.equal(matchesSkillIntent(uiSkill, text), false, `UI Skill 不应误判浏览器/桌面操作：${text}`);
    const res = resolveSkillPrompt({
      skills: allSkills, enabledPluginIds: allEnabled, scene: 'coding', projectRoot: null, userText: text,
    });
    assert.deepEqual(res.includedIds, [], `不应自动注入正文：${text}`);
    assert.doesNotMatch(res.prompt, /测试正文-/u, text);
  }
});

test('显式选择 Skill 优先级最高，无相关任务仅提供精简目录不注入正文', () => {
  const explicitOverride = resolveSkillPrompt({
    skills: allSkills, enabledPluginIds: allEnabled, scene: 'office', projectRoot: null,
    explicitSkillIds: [uiSkill.id],
    userText: '仅优化这份 Word 文档排版',
  });
  assert.equal(explicitOverride.includedIds[0], uiSkill.id);
  assert.match(explicitOverride.prompt, /测试正文-ui-design-craft/u);

  const unrelatedOffice = resolveSkillPrompt({
    skills: allSkills, enabledPluginIds: allEnabled, scene: 'office', projectRoot: null,
    userText: '你好，请问今天适合做什么？',
  });
  assert.deepEqual(unrelatedOffice.includedIds, []);
  assert.equal(unrelatedOffice.catalogIds.length, 6);
  assert.doesNotMatch(unrelatedOffice.prompt, /测试正文-/u);

  const unrelatedCoding = resolveSkillPrompt({
    skills: allSkills, enabledPluginIds: allEnabled, scene: 'coding', projectRoot: null,
    userText: '修复登录接口的空指针异常',
  });
  assert.deepEqual(unrelatedCoding.includedIds, []);
  // 目录严格按 ID 字典序稳定排列，保护 Prompt Cache 前缀稳定。
  assert.deepEqual(unrelatedCoding.catalogIds, [uiSkill.id, motionSkill.id].sort((a, b) => a.localeCompare(b)));
});

test('Motion Skill 跨插件回归：办公与视频任务不误触发，与 UI 设计协同加载', () => {
  const negativeCases = [
    '帮我优化这份 Word 文档的排版，不要修改文字、数据和图片内容',
    '给这份 PPT 演示文稿加切换动画并美化排版',
    '给 PPT 加切换动画。同时优化动画性能',
    '帮我做 Excel 图表和样式优化，保留原有公式',
    '帮我生成 20 秒产品宣传片视频，带转场动画和配音',
    '修复 Java Spring Boot 启动失败',
    '优化 Agent 执行任务的卡顿',
    '只做 UI 布局，不做动画',
    '检查 /motion/index.ts 的导出内容',
    '修复代码折叠功能',
    '不要加按钮悬停效果',
    '给 PPT 幻灯片加展开效果',
  ];
  for (const text of negativeCases) {
    assert.equal(matchesSkillIntent(motionSkill, text), false, `Motion Skill 不应误匹配：${text}`);
  }

  const positiveCases = [
    '请为登录权限设置弹窗优化微交互',
    '优化 API 请求过程的按钮加载动效',
    '侧栏展开收起效果',
    '按钮悬停效果',
  ];
  for (const text of positiveCases) {
    assert.equal(matchesSkillIntent(motionSkill, text), true, `Motion Skill 应正常匹配：${text}`);
  }

  // 渐进式加载：普通对话即使命中 UI+Motion 语义也不预先注入正文，改为显式选择或模型按需调用 load_skill。
  const dualAuto = resolveSkillPrompt({
    skills: allSkills, enabledPluginIds: allEnabled, scene: 'coding', projectRoot: null,
    userText: '重构这个设置页面的布局，并优化展开折叠动画性能',
  });
  assert.deepEqual(dualAuto.includedIds, []);
  assert.ok(dualAuto.catalogIds.includes(uiSkill.id));
  assert.ok(dualAuto.catalogIds.includes(motionSkill.id));

  const dualExplicit = resolveSkillPrompt({
    skills: allSkills, enabledPluginIds: allEnabled, scene: 'coding', projectRoot: null,
    explicitSkillIds: [uiSkill.id, motionSkill.id],
    userText: '重构这个设置页面的布局，并优化展开折叠动画性能',
  });
  assert.ok(dualExplicit.includedIds.includes(uiSkill.id));
  assert.ok(dualExplicit.includedIds.includes(motionSkill.id));
  assert.match(dualExplicit.prompt, /多技能协同分工/u);
});
