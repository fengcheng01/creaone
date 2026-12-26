import assert from 'node:assert/strict';
import test from 'node:test';
import {
  COMPUTER_USE_LIMITS, classifyDesktopAction, classifyDesktopActionForGrant, desktopToolsForStage,
  isDesktopHighImpactAction, isDesktopSensitiveApp, isPredictableWindowRoutineClick,
} from '../common/computer-use.ts';
import {
  ElementIdAllocator, buildObservation, computeDelta, findElements, pathKey,
} from '../src/integrations/computer-use/observations.ts';

const target = { appName: 'Notes', title: '文稿', appId: 'com.example.notes', pid: 1, nativeWindowId: 'w1', windowEpoch: 1 };
const element = (path, role, extra = {}) => ({
  path, role, enabled: true, actions: ['press'], ...extra,
});

function observe(elements, allocator = new ElementIdAllocator(), options = {}) {
  return buildObservation({
    wire: {
      capturedAt: '2026-12-26T00:00:00.000Z', dataVersion: null, completeness: options.completeness ?? 'complete',
      truncatedReason: options.truncatedReason ?? null, redactions: [], elements,
    },
    allocator, includeValues: options.includeValues === true, observationId: 'obs', revision: options.revision ?? 1,
    mode: 'full', windowBindingId: 'binding', driverGeneration: 1, grantEpoch: 1, target,
  });
}

test('观察按路径稳定分配短 ID，过滤空布局容器并保留有内容容器的归属', () => {
  const { observation } = observe([
    element([0], 'group', { actions: [] }),
    element([1], 'group', { name: '表单', actions: [] }),
    element([1, 0], 'text_field', { name: '标题', actions: ['focus', 'set_value'] }),
    element([2], 'button', { name: '保存' }),
    element([2, 0], 'static_text', { name: '未命名' }),
    element([3], 'table', { actions: [] }),
  ]);
  const ids = observation.elements.map(item => [item.role, item.name, item.parentId]);
  assert.deepEqual(ids, [
    ['group', '表单', undefined],
    ['text_field', '标题', 'e1'],
    ['button', '保存', undefined],
    ['static_text', '未命名', 'e3'],
    ['table', undefined, undefined],
  ]);
  assert.equal(observation.completeness, 'complete');
  assert.equal(observation.elements[1].depth, 2);
});

test('敏感控件在源头不回传值，输入类字段默认只给标签，显式 includeValues 才读取', () => {
  const { observation } = observe([
    element([0], 'secure_text_field', { name: '密码', value: 'secret-value', secure: true }),
    element([1], 'text_field', { name: '标题', value: '未命名', actions: ['focus', 'set_value'] }),
    element([2], 'static_text', { name: '状态', value: '已保存' }),
    element([3], 'checkbox', { name: '自动保存', checked: 'checked' }),
  ]);
  const [secure, field, text, checkbox] = observation.elements;
  assert.equal(secure.value, undefined);
  assert.equal(secure.redacted, 'secure_value');
  assert.equal(field.value, undefined);
  assert.equal(field.redacted, 'field_value');
  assert.equal(text.value, '已保存');
  assert.equal(checkbox.checked, 'checked');
  assert.ok(observation.redactions.includes('secure_value'));
  assert.ok(observation.redactions.includes('field_value'));

  const withValues = observe([
    element([0], 'text_field', { name: '标题', value: '未命名', actions: ['focus', 'set_value'] }),
    element([1], 'secure_text_field', { name: '密码', value: 'secret-value', secure: true }),
  ], new ElementIdAllocator(), { includeValues: true }).observation;
  assert.equal(withValues.elements[0].value, '未命名');
  assert.equal(withValues.elements[1].value, undefined, 'includeValues 也不能读取敏感控件的值');
});

test('观察超过深度、节点数或字节上限时如实标记 partial 与原因', () => {
  const deep = observe([element(Array.from({ length: COMPUTER_USE_LIMITS.observation.maxDepth + 1 }, (_, i) => i), 'button')]);
  assert.equal(deep.observation.completeness, 'partial');
  assert.equal(deep.observation.truncatedReason, 'depth_limit');

  const many = observe(Array.from({ length: COMPUTER_USE_LIMITS.observation.maxNodes + 10 }, (_, i) => element([i], 'button', { name: 'b' + i })));
  assert.equal(many.observation.elements.length, COMPUTER_USE_LIMITS.observation.maxNodes);
  assert.equal(many.observation.completeness, 'partial');
  assert.equal(many.observation.truncatedReason, 'node_limit');

  const wide = observe(Array.from({ length: 400 }, (_, i) => element([i], 'static_text', {
    name: 'x'.repeat(COMPUTER_USE_LIMITS.observation.maxStringChars),
  })));
  assert.equal(wide.observation.completeness, 'partial');
  assert.equal(wide.observation.truncatedReason, 'byte_limit');
});

test('名称与值按长度上限截断并标记，不静默丢弃', () => {
  const { observation } = observe([element([0], 'static_text', { name: 'n'.repeat(1200), value: 'v'.repeat(1200) })]);
  assert.equal(observation.elements[0].name.length, COMPUTER_USE_LIMITS.observation.maxStringChars);
  assert.equal(observation.elements[0].value.length, COMPUTER_USE_LIMITS.observation.maxStringChars);
  assert.equal(observation.elements[0].truncated, true);
  assert.equal(observation.elements[0].redacted, 'long_text');
});

test('差量观察保持未变化控件的短 ID，报告新增、移除与状态变化', () => {
  const allocator = new ElementIdAllocator();
  const stable = Array.from({ length: 6 }, (_, i) => element([i + 2], 'button', { name: '按钮' + i }));
  const base = observe([
    element([0], 'checkbox', { name: '自动保存', checked: 'unchecked' }),
    element([1], 'button', { name: '保存' }),
    ...stable,
  ], allocator).built;
  const next = observe([
    element([0], 'checkbox', { name: '自动保存', checked: 'checked' }),
    element([1], 'button', { name: '保存' }),
    ...stable,
    element([8], 'button', { name: '导出' }),
  ], allocator).built;
  const { delta, unreliable } = computeDelta(base, next);
  assert.equal(unreliable, false);
  assert.deepEqual(delta.added.map(item => [item.name, item.elementId]), [['导出', 'e9']]);
  assert.deepEqual(delta.removed, []);
  assert.deepEqual(delta.changed, [{ elementId: 'e1', checked: 'checked' }]);
  assert.equal(next.elements.get(pathKey([0])).info.elementId, 'e1', '未变化的控件保持同一个短 ID');
});

test('基准或本次被截断、变化比例过大时差量标记为不可靠', () => {
  const allocator = new ElementIdAllocator();
  const base = observe([element([0], 'button', { name: 'a' }), element([1], 'button', { name: 'b' })], allocator).built;
  const partial = observe([element([0], 'button', { name: 'a' }), element([1], 'button', { name: 'b' })], allocator, {
    completeness: 'partial', truncatedReason: 'node_limit',
  }).built;
  assert.equal(computeDelta(base, partial).unreliable, true);

  const rebuilt = observe([
    element([0], 'button', { name: 'c' }), element([1], 'button', { name: 'd' }), element([2], 'button', { name: 'e' }),
    element([3], 'button', { name: 'f' }), element([4], 'button', { name: 'g' }), element([5], 'button', { name: 'h' }),
    element([7], 'button', { name: 'i' }),
  ], allocator).built;
  assert.equal(computeDelta(base, rebuilt).unreliable, true);
});

test('语义查找只在当前观察内匹配，不做 OCR 或坐标猜测', () => {
  const { observation } = observe([
    element([0], 'button', { name: '保存' }), element([1], 'button', { name: '另存为' }), element([2], 'button', { name: '保存副本' }),
  ]);
  assert.deepEqual(findElements(observation.elements, { name: '保存' }).map(item => item.elementId), ['e1']);
  assert.equal(findElements(observation.elements, { nameContains: '保存' }).length, 2);
  assert.deepEqual(findElements(observation.elements, { elementId: 'e2' }).map(item => item.name), ['另存为']);
  assert.deepEqual(findElements(observation.elements, { role: 'button', nameContains: '副本' }).map(item => item.name), ['保存副本']);
  assert.deepEqual(findElements(observation.elements, { role: 'table' }), []);
});

test('动作风险按类型与目标角色判定，模型只能提升不能降低', () => {
  assert.equal(classifyDesktopAction('click', 'button'), 'impactful');
  assert.equal(classifyDesktopAction('click', 'checkbox'), 'reversible');
  assert.equal(classifyDesktopAction('click', 'tab'), 'reversible');
  assert.equal(classifyDesktopAction('click', 'tree_item'), 'reversible');
  assert.equal(classifyDesktopAction('click', undefined), 'impactful');
  assert.equal(classifyDesktopAction('set_value', 'text_field'), 'reversible');
  assert.equal(classifyDesktopAction('set_value', 'text_field', 'impactful'), 'impactful');
  assert.equal(classifyDesktopAction('click', 'button', 'reversible'), 'impactful', '模型声明不能把有后果的点击降为可逆');
  assert.equal(classifyDesktopAction('press', undefined), 'impactful');
  assert.equal(classifyDesktopAction('click_point', undefined), 'impactful');
  assert.equal(classifyDesktopAction('scroll', 'scroll_area'), 'reversible');

  // 正式环境默认规则仅信任控件语义角色：任何按钮一律判为 impactful，模型仍不可降级。
  assert.equal(classifyDesktopAction('click', 'button', 'reversible'), 'impactful');
  assert.equal(classifyDesktopAction('click', 'link'), 'impactful');

  // 按窗口实际授予的确认级别判定：strict 保持默认逐项强确认；window_once 仅放行可预期常规交互。
  assert.equal(classifyDesktopActionForGrant('strict', { kind: 'click', role: 'button', name: '保存' }), 'impactful');
  assert.equal(classifyDesktopActionForGrant('strict', { kind: 'click', role: 'button', name: '切换页面' }), 'impactful');
  for (const routine of ['保存', '切换页面', '下一页', '刷新', '搜索', '取消', 'Next Page', 'Save', 'Refresh']) {
    assert.equal(isPredictableWindowRoutineClick({ kind: 'click', role: 'button', name: routine }), true, `可预期常规按钮：${routine}`);
    assert.equal(classifyDesktopActionForGrant('window_once', { kind: 'click', role: 'button', name: routine }), 'reversible');
  }
  // 无法可靠判断后果的按钮（无名称/未知业务/模糊确认词）、菜单项、链接与明确高后果动作一律强制单独确认。
  for (const unpredictable of ['', undefined, '立即办理', '同步到线上', '执行任务', '确定', '确认', '继续', '应用', '提交', 'OK', 'Apply', 'Submit', 'Continue']) {
    assert.equal(
      classifyDesktopActionForGrant('window_once', { kind: 'click', role: 'button', name: unpredictable }),
      'impactful',
      `无法可靠判断后果的按钮必须单独确认：${String(unpredictable)}`,
    );
  }
  for (const dangerous of ['删除', '清空', '重置', '导出', '上传', '发送', '支付', '退出登录', '修改密码', 'Delete Item', 'Export CSV']) {
    assert.equal(isDesktopHighImpactAction({ kind: 'click', role: 'button', name: dangerous }), true, `高后果按钮必须拦截：${dangerous}`);
    assert.equal(classifyDesktopActionForGrant('window_once', { kind: 'click', role: 'button', name: dangerous }), 'impactful');
  }
  assert.equal(classifyDesktopActionForGrant('window_once', { kind: 'click', role: 'menu_item', name: '刷新' }), 'impactful');
  assert.equal(isDesktopHighImpactAction({ kind: 'click', role: 'link', name: '帮助' }), true);
  assert.equal(isDesktopHighImpactAction({ kind: 'press', role: undefined, name: undefined }), true);
  assert.equal(isDesktopHighImpactAction({ kind: 'click_point', role: undefined, name: undefined }), true);
  assert.equal(isDesktopHighImpactAction({ kind: 'click', role: 'button', name: '保存', declared: 'impactful' }), true);
  assert.equal(
    classifyDesktopActionForGrant('window_once', { kind: 'click', role: 'button', name: '保存', purpose: '保存并删除旧文件' }),
    'impactful',
    'purpose 命中高后果关键词时必须拦截',
  );
});

test('视觉工具只在 m3 阶段进入工具清单，敏感应用始终拒绝绑定', () => {
  assert.equal(desktopToolsForStage('m1').includes('desktop_screenshot'), false);
  assert.equal(desktopToolsForStage('m2').includes('desktop_locate'), false);
  assert.equal(desktopToolsForStage('m3').includes('desktop_locate'), true);
  assert.equal(isDesktopSensitiveApp('com.apple.SecurityAgent'), true);
  assert.equal(isDesktopSensitiveApp('com.1password.1password'), true);
  assert.equal(isDesktopSensitiveApp('com.example.notes'), false);
});
