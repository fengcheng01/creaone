import assert from 'node:assert/strict';
import test from 'node:test';
import {
  COMPUTER_USE_LIMITS, DEFAULT_COMPUTER_USE_CONFIG, classifyDesktopAction, classifyDesktopActionForGrant,
  classifyDesktopTaskActionCategory, desktopToolsForStage, isDesktopHighImpactAction, isDesktopSensitiveApp,
  migrateComputerUseConfig, normalizeDesktopTaskScope,
} from '../common/computer-use.ts';
import { parseDiscoveredModelMetadata, resolveModelVisionSupport } from '../common/model-specs.ts';
import {
  ElementIdAllocator, buildObservation, computeDelta, findElements, pathKey,
} from '../src/integrations/computer-use/observations.ts';
import { compactDesktopResult } from '../src/tools/desktop-tools.ts';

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

  // 按窗口实际授予的确认级别判定：strict 保持默认逐项强确认；window_once 一次确认后放行常规点击、切页与本地保存。
  assert.equal(classifyDesktopActionForGrant('strict', { kind: 'click', role: 'button', name: '保存' }), 'impactful');
  assert.equal(classifyDesktopActionForGrant('strict', { kind: 'click', role: 'button', name: '切换页面' }), 'impactful');
  assert.equal(classifyDesktopActionForGrant('strict', { kind: 'click', role: 'button', name: '下一步' }), 'impactful');
  for (const routine of ['保存', '切换页面', '下一页', '刷新', '搜索', '取消', '确定', '下一步', '查看详情', '应用筛选', '编辑条目', 'Next Page', 'Save', 'Refresh']) {
    assert.equal(classifyDesktopActionForGrant('window_once', { kind: 'click', role: 'button', name: routine }), 'reversible', `常规按钮免重复弹窗：${routine}`);
  }
  assert.equal(classifyDesktopActionForGrant('window_once', { kind: 'click', role: 'menu_item', name: '刷新' }), 'reversible');
  // 明确高后果动作、外部链接、真实键鼠与显式 impactful 声明在 window_once 下仍一律强制单独确认。
  for (const dangerous of [
    '删除', '移除', '清空', '重置', '格式化', '卸载', '覆盖',
    '支付', '付款', '下单', '转账', '发送', '群发', '发布', '分享给', '导出', '上传',
    '修改密码', '安全配置', '授权', '关闭应用', '退出登录', '关机', '重启',
    'Delete Item', 'Export CSV', 'Send Message', 'Pay Now', 'Reset Password',
  ]) {
    assert.equal(isDesktopHighImpactAction({ kind: 'click', role: 'button', name: dangerous }), true, `高后果按钮必须拦截：${dangerous}`);
    assert.equal(classifyDesktopActionForGrant('window_once', { kind: 'click', role: 'button', name: dangerous }), 'impactful');
  }
  assert.equal(isDesktopHighImpactAction({ kind: 'click', role: 'link', name: '帮助' }), true);
  assert.equal(classifyDesktopActionForGrant('window_once', { kind: 'click', role: 'link', name: '帮助' }), 'impactful');
  assert.equal(isDesktopHighImpactAction({ kind: 'press', role: undefined, name: undefined }), true);
  assert.equal(isDesktopHighImpactAction({ kind: 'click_point', role: undefined, name: undefined }), true);
  assert.equal(isDesktopHighImpactAction({ kind: 'click', role: 'button', name: '保存', declared: 'impactful' }), true);
  assert.equal(
    classifyDesktopActionForGrant('window_once', { kind: 'click', role: 'button', name: '保存', purpose: '保存并删除旧文件' }),
    'impactful',
    'purpose 命中高后果关键词时必须拦截',
  );
  // 显式传入 allowedActions 时，未获批类别必须判定需确认追加。
  assert.equal(
    classifyDesktopActionForGrant('window_once', { kind: 'click', role: 'button', name: '保存' }, ['read', 'form_edit']),
    'impactful',
  );
  assert.equal(
    classifyDesktopActionForGrant('window_once', { kind: 'click', role: 'button', name: '保存' }, ['read', 'save']),
    'reversible',
  );
});

test('任务动作分类与任务范围归一化：按结构/角色/意图归类并冻结窄范围', () => {
  assert.equal(classifyDesktopTaskActionCategory({ kind: 'set_value', role: 'text_field' }), 'form_edit');
  assert.equal(classifyDesktopTaskActionCategory({ kind: 'click', role: 'checkbox', name: '自动保存' }), 'form_edit');
  assert.equal(classifyDesktopTaskActionCategory({ kind: 'click', role: 'tab', name: '详情页' }), 'navigate');
  assert.equal(classifyDesktopTaskActionCategory({ kind: 'scroll', role: 'scroll_area' }), 'navigate');
  assert.equal(classifyDesktopTaskActionCategory({ kind: 'click', role: 'button', name: '保存' }), 'save');
  assert.equal(classifyDesktopTaskActionCategory({ kind: 'click', role: 'button', name: '下一步' }), 'navigate');
  assert.equal(classifyDesktopTaskActionCategory({ kind: 'click', role: 'link', name: '帮助' }), 'high_impact');
  assert.equal(classifyDesktopTaskActionCategory({ kind: 'press', role: undefined }), 'high_impact');
  assert.equal(classifyDesktopTaskActionCategory({ kind: 'click_point', role: undefined }), 'high_impact');
  assert.equal(classifyDesktopTaskActionCategory({ kind: 'click', role: 'button', name: '导出' }), 'high_impact');
  assert.equal(classifyDesktopTaskActionCategory({ kind: 'click', role: 'button', name: '保存', declared: 'impactful' }), 'high_impact');

  // 首次显式指定窄范围时，严格只保留 read + 显式类别。
  const narrow = normalizeDesktopTaskScope({
    capabilities: ['read', 'act'],
    taskSummary: '仅修改标题并勾选自动保存',
    allowedActions: ['form_edit'],
  });
  assert.equal(narrow.summary, '仅修改标题并勾选自动保存');
  assert.deepEqual(narrow.allowedActions, ['read', 'form_edit']);

  // 复用已有窄范围且未新增能力、未显式指定 allowedActions 时，绝不自动放宽为全集。
  const kept = normalizeDesktopTaskScope({
    capabilities: ['read', 'act'],
    previousCapabilities: ['read', 'act'],
    existing: narrow,
  });
  assert.deepEqual(kept, narrow);

  // 新增 paginate 能力时，仅补 paginate，不自动补 navigate/save。
  const widened = normalizeDesktopTaskScope({
    capabilities: ['read', 'act', 'paginate'],
    previousCapabilities: ['read', 'act'],
    existing: narrow,
  });
  assert.deepEqual(widened.allowedActions, ['read', 'paginate', 'form_edit']);

  // 首次未指定 allowedActions 时按能力推导完整常规默认范围。
  const defaults = normalizeDesktopTaskScope({ capabilities: ['read', 'act', 'paginate'] });
  assert.deepEqual(defaults.allowedActions, ['read', 'paginate', 'form_edit', 'navigate', 'save']);
});

test('视觉工具只在 m3 阶段进入工具清单，敏感应用始终拒绝绑定', () => {
  assert.equal(desktopToolsForStage('m1').includes('desktop_screenshot'), false);
  assert.equal(desktopToolsForStage('m2').includes('desktop_locate'), false);
  assert.equal(desktopToolsForStage('m3').includes('desktop_locate'), true);
  assert.equal(isDesktopSensitiveApp('com.apple.SecurityAgent'), true);
  assert.equal(isDesktopSensitiveApp('com.1password.1password'), true);
  assert.equal(isDesktopSensitiveApp('com.example.notes'), false);
});

test('旧 M1/M2/M3 配置平滑迁移：保留启用状态，收紧残留图像开关，不扩大既有授权', () => {
  // 损坏或非法数据一律回到默认关闭。
  assert.deepEqual(migrateComputerUseConfig(null).config, DEFAULT_COMPUTER_USE_CONFIG);
  assert.deepEqual(migrateComputerUseConfig({ enabled: true, stage: 'm9' }).config, DEFAULT_COMPUTER_USE_CONFIG);
  assert.deepEqual(migrateComputerUseConfig('invalid').config, DEFAULT_COMPUTER_USE_CONFIG);

  // 旧 m1 配置即使残留打开了图像外发开关，迁移后也强制归 false。
  const fromM1 = migrateComputerUseConfig({
    enabled: true,
    stage: 'm1',
    visionModel: { providerId: 'p1', modelId: 'gpt-4o' },
    sessionImageProjection: true,
    externalImageProjection: true,
    visionServiceAllowed: true,
  });
  assert.equal(fromM1.migrated, true);
  assert.equal(fromM1.config.configVersion, 2);
  assert.equal(fromM1.config.stagePolicy, 'adaptive');
  assert.equal(fromM1.config.migratedFromStage, 'm1');
  assert.equal(fromM1.config.enabled, true);
  assert.equal(fromM1.config.sessionImageProjection, false);
  assert.equal(fromM1.config.externalImageProjection, false);
  assert.equal(fromM1.config.visionServiceAllowed, false);
  assert.deepEqual(fromM1.config.visionModel, { providerId: 'p1', modelId: 'gpt-4o' });

  // 旧 m2 配置保持关闭状态且收紧残留图像开关。
  const fromM2 = migrateComputerUseConfig({
    enabled: false,
    stage: 'm2',
    visionModel: null,
    sessionImageProjection: true,
    externalImageProjection: false,
    visionServiceAllowed: true,
  });
  assert.equal(fromM2.migrated, true);
  assert.equal(fromM2.config.enabled, false);
  assert.equal(fromM2.config.migratedFromStage, 'm2');
  assert.equal(fromM2.config.sessionImageProjection, false);
  assert.equal(fromM2.config.visionServiceAllowed, false);

  // 旧 m3 配置原样保留用户已经明确授予或关闭的图像限制。
  const fromM3 = migrateComputerUseConfig({
    enabled: true,
    stage: 'm3',
    visionModel: { providerId: 'p1', modelId: 'gpt-4o' },
    sessionImageProjection: true,
    externalImageProjection: false,
    visionServiceAllowed: true,
  });
  assert.equal(fromM3.migrated, true);
  assert.equal(fromM3.config.migratedFromStage, 'm3');
  assert.equal(fromM3.config.sessionImageProjection, true);
  assert.equal(fromM3.config.externalImageProjection, false);
  assert.equal(fromM3.config.visionServiceAllowed, true);

  // 旧 m3 但无指定覆盖模型时，悬空的 visionServiceAllowed 必须收紧为 false，避免静默放行自动匹配的辅助模型。
  const fromM3NoModel = migrateComputerUseConfig({
    enabled: true,
    stage: 'm3',
    visionModel: null,
    sessionImageProjection: false,
    externalImageProjection: false,
    visionServiceAllowed: true,
  });
  assert.equal(fromM3NoModel.migrated, true);
  assert.equal(fromM3NoModel.config.visionServiceAllowed, false);

  // v2 幂等。
  const v2 = migrateComputerUseConfig(fromM3.config);
  assert.equal(v2.migrated, false);
  assert.deepEqual(v2.config, fromM3.config);
});

test('模型视觉能力自动判断：遵循 运行时实测 > /models 声明 > 官方规格 > 型号族 > unknown', () => {
  const discovered = parseDiscoveredModelMetadata({
    id: 'custom-vision',
    input_modalities: ['text', 'image'],
  });
  assert.equal(discovered.supportsVision, true);
  assert.equal(resolveModelVisionSupport({ modelId: 'custom-vision', discovered }).support, 'supported');
  assert.equal(resolveModelVisionSupport({ modelId: 'custom-vision', discovered, runtimeVerified: false }).support, 'unsupported');
  assert.equal(resolveModelVisionSupport({ modelId: 'gpt-4o' }).support, 'supported');
  assert.equal(resolveModelVisionSupport({ modelId: 'mimo-v2.6-pro', provider: { name: 'Xiaomi', baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1' } }).support, 'supported');
  assert.equal(resolveModelVisionSupport({ modelId: 'deepseek-flash', provider: { name: 'DeepSeek' } }).support, 'supported');
  assert.equal(resolveModelVisionSupport({ modelId: 'deepseek-v4-pro', provider: { name: 'DeepSeek' } }).support, 'unsupported');
  assert.equal(resolveModelVisionSupport({ modelId: 'auto/gpt-4o', provider: { name: 'Magpie 本地路由' } }).support, 'unknown');
  assert.equal(resolveModelVisionSupport({ modelId: 'unknown-internal-model-v1' }).support, 'unknown');
  assert.equal(COMPUTER_USE_LIMITS.batchSteps, 8);
});

test('P1-5 独立复现：compactDesktopResult 对 delta.changed 必须完整保留 enabled、offscreen、actions 等状态变化', () => {
  const change = {
    elementId: 'e1',
    enabled: true,
    offscreen: false,
    actions: [],
    box: { x: 1.4, y: 2.6, width: 30.2, height: 10.8 },
  };
  const compactSmall = compactDesktopResult('desktop_observe', {
    observationId: 'obs-2',
    elements: [{ elementId: 'e1', role: 'button', enabled: true, offscreen: false, actions: [] }],
    delta: {
      added: [{ elementId: 'e2', role: 'button', enabled: true, offscreen: false, actions: [] }],
      changed: [change],
    },
  });
  assert.deepEqual(compactSmall.delta.changed, [
    {
      elementId: 'e1',
      enabled: true,
      offscreen: false,
      actions: [],
      box: { x: 1, y: 3, width: 30, height: 11 },
    },
  ], 'delta.changed 不得删除 enabled: true / offscreen: false / actions: []');
  assert.equal(compactSmall.delta.added[0].enabled, undefined, 'delta.added 仍按默认值精简');
  assert.equal(compactSmall.delta.added[0].offscreen, undefined);

  // elements > 30 分支同样保留 delta 且不误裁剪 delta.changed
  const manyElements = Array.from({ length: 35 }, (_, idx) => ({
    elementId: `e${idx + 1}`, role: 'button', name: `按钮${idx + 1}`, actions: ['press'],
  }));
  const compactLarge = compactDesktopResult('desktop_observe', {
    observationId: 'obs-3',
    elements: manyElements,
    delta: { changed: [change] },
  });
  assert.deepEqual(compactLarge.delta.changed[0].enabled, true);
  assert.deepEqual(compactLarge.delta.changed[0].offscreen, false);
  assert.deepEqual(compactLarge.delta.changed[0].actions, []);
});

test('截断快照经构建、差量、压缩后仍能恢复可见并清除旧字段，采样范围改变时回退', () => {
  const allocator = new ElementIdAllocator();
  const options = { completeness: 'partial', truncatedReason: 'node_limit' };
  const stable = [1, 2, 3].map(i => element([i], 'button', { name: 'b' + i }));
  const before = observe([element([0], 'checkbox', {
    name: '旧名', value: '旧值', offscreen: true, checked: 'checked', enabled: false,
    box: { x: 0, y: 0, width: 20, height: 20 },
  }), ...stable], allocator, options);
  const after = observe([element([0], 'checkbox', { actions: [], offscreen: false }), ...stable], allocator, options);
  const { delta, unreliable } = computeDelta(before.built, after.built);
  assert.equal(unreliable, false);
  const sent = JSON.parse(JSON.stringify(compactDesktopResult('desktop_observe', { elements: [], delta })));
  assert.deepEqual(sent.delta.changed, [{
    elementId: 'e1', name: null, value: null, checked: null, offscreen: false, enabled: true, actions: [], box: null,
  }]);
  const moved = observe([element([5], 'checkbox'), ...stable], allocator, options);
  assert.equal(computeDelta(after.built, moved.built).unreliable, true);
});
