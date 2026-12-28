import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { computeFloatingTooltipPosition } from '../src/utils/floatingTooltip.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

test('对话中间标签悬浮时优先向下展开', () => {
  const pos = computeFloatingTooltipPosition({
    triggerRect: { left: 120, top: 260, right: 260, bottom: 284, width: 140, height: 24 },
    tooltipSize: { width: 260, height: 110 },
    viewport: { width: 1280, height: 800 },
    obstacleRects: [{ left: 0, top: 680, right: 1280, bottom: 800, width: 1280, height: 120 }],
  });
  assert.equal(pos.placement, 'bottom');
  assert.equal(pos.hidden, false);
  assert.equal(pos.top, 290);
  assert.equal(pos.left, 120);
});

test('对话底部标签空间不足时自动向上展开且不与输入框重叠', () => {
  const composer = { left: 0, top: 660, right: 1280, bottom: 800, width: 1280, height: 140 };
  const pos = computeFloatingTooltipPosition({
    triggerRect: { left: 180, top: 620, right: 320, bottom: 644, width: 140, height: 24 },
    tooltipSize: { width: 260, height: 120 },
    viewport: { width: 1280, height: 800 },
    obstacleRects: [composer],
  });
  assert.equal(pos.placement, 'top');
  assert.equal(pos.hidden, false);
  assert.ok(pos.top + 120 <= composer.top, '浮层底部不得与输入框顶部重叠');
  assert.equal(pos.top, 620 - 6 - 120);
});

test('高 DPI 缩放（100%/125%/150%）等效视口下边界夹紧正确', () => {
  // 1920x1080 屏幕在 100%、125%、150% 缩放下的 CSS 逻辑视口尺寸
  for (const viewport of [
    { width: 1920, height: 1080 },
    { width: 1536, height: 864 },
    { width: 1280, height: 720 },
  ]) {
    const composerTop = viewport.height - 130;
    const triggerTop = composerTop - 42;
    const pos = computeFloatingTooltipPosition({
      triggerRect: {
        left: viewport.width - 140,
        top: triggerTop,
        right: viewport.width - 20,
        bottom: triggerTop + 24,
        width: 120,
        height: 24,
      },
      tooltipSize: { width: 300, height: 140 },
      viewport,
      obstacleRects: [{ left: 0, top: composerTop, right: viewport.width, bottom: viewport.height, width: viewport.width, height: 130 }],
    });
    assert.equal(pos.placement, 'top', `${viewport.width}x${viewport.height} 下应向上展开`);
    assert.ok(pos.left >= 8 && pos.left + 300 <= viewport.width - 8, '右侧不得溢出视口');
    assert.ok(pos.top >= 8 && pos.top + 140 <= composerTop, '顶部不得越界且不遮挡输入框');
  }
});

test('触发元素滚出可视区时自动隐藏浮层', () => {
  const posAbove = computeFloatingTooltipPosition({
    triggerRect: { left: 100, top: -40, right: 220, bottom: -16, width: 120, height: 24 },
    tooltipSize: { width: 240, height: 100 },
    viewport: { width: 1280, height: 720 },
  });
  assert.equal(posAbove.hidden, true);

  const posBehindComposer = computeFloatingTooltipPosition({
    triggerRect: { left: 100, top: 690, right: 220, bottom: 714, width: 120, height: 24 },
    tooltipSize: { width: 240, height: 100 },
    viewport: { width: 1280, height: 720 },
    obstacleRects: [{ left: 0, top: 600, right: 1280, bottom: 720, width: 1280, height: 120 }],
  });
  assert.equal(posBehindComposer.hidden, true);
});

test('TurnActivity 移除重复原生 title 且 app.css 提示框移除背景模糊改为不透明背景', () => {
  const tsx = readFileSync(join(root, 'src/components/chat/TurnActivity.tsx'), 'utf8');
  assert.equal(tsx.includes('<FloatingTooltip'), true, '应复用统一浮层组件 FloatingTooltip');
  const pillMatches = [...tsx.matchAll(/<span\s+[^>]*className=\{`turn-cap-pill[^>]*>/gu)];
  assert.ok(pillMatches.length >= 2, '应找到 MCP 与 Skill 两个标签节点');
  for (const match of pillMatches) {
    assert.equal(/\btitle=/u.test(match[0]), false, '工具标签不得保留重复的原生 title 提示');
  }

  const css = readFileSync(join(root, 'src/styles/app.css'), 'utf8');
  const blockMatch = css.match(/\.turn-cap-tooltip\s*\{([^}]*)\}/u);
  assert.ok(blockMatch, '应存在 .turn-cap-tooltip 样式块');
  const block = blockMatch[1];
  assert.equal(/backdrop-filter/u.test(block), false, '.turn-cap-tooltip 不得使用 backdrop-filter');
  assert.equal(/transparent|color-mix/u.test(block), false, '.turn-cap-tooltip 应使用完全不透明背景');
  assert.match(block, /background:\s*var\(--bg-elevated\)/u, '应使用纯不透明主题表面色 --bg-elevated');
  assert.match(block, /position:\s*fixed/u, 'Portal 浮层应使用 fixed 定位');
});
