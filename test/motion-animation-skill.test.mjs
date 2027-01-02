import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createKeychain } from '../electron/keychain.ts';
import {
  MOTION_ANIMATION_PLUGIN_ID,
  UI_DESIGN_PLUGIN_ID,
  matchesSkillIntent,
  resolveSkillPrompt,
} from '../src/runtime/skill-prompt.ts';
import { turnPrompt } from '../src/runtime/harnesses/types.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { pluginManifestSchema } from '../src/shared/contract.ts';
import { Store } from '../src/storage/db.ts';
import { PluginLoader } from '../src/tools/plugin-loader.ts';
import { startFakeModel } from './fixtures/fake-model.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const motionPluginDir = join(repoRoot, 'assets', 'builtin', 'plugins', MOTION_ANIMATION_PLUGIN_ID);
const uiPluginDir = join(repoRoot, 'assets', 'builtin', 'plugins', UI_DESIGN_PLUGIN_ID);
const host = { encrypt: value => Buffer.from(value).toString('base64'), decrypt: value => Buffer.from(value).toString() };
const cleanupQueues = new WeakMap();

function after(t, cleanup) {
  let queue = cleanupQueues.get(t);
  if (!queue) {
    queue = [];
    cleanupQueues.set(t, queue);
    t.after(async () => {
      let firstError;
      for (const callback of queue.splice(0).reverse()) {
        try {
          await callback();
        } catch (error) {
          firstError ??= error;
        }
      }
      if (firstError) throw firstError;
    });
  }
  queue.push(cleanup);
}

function tempDir(t, prefix) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  after(t, () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function loadManifest(dir) {
  return JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8'));
}

function manifestToSkill(manifest, pluginId, contentMd) {
  const item = manifest.skills[0];
  return {
    id: `${pluginId}:${item.id}`,
    pluginId,
    source: 'builtin',
    scene: item.scene,
    name: item.name,
    description: item.description,
    installPath: join(repoRoot, 'assets', 'builtin', 'plugins', pluginId, item.path),
    contentMd,
    enabled: true,
    always: false,
    match: item.match,
  };
}

const SKILL_BODY_MARKER = '本技能源自 Motion 官方免费 MIT 版';
const RULE_MARKER = '禁止持续布局动画';
const COORDINATION_MARKER = '多技能协同分工';

test('内置 Motion 动效 Skill 资产符合 Schema、MIT 许可、固定来源与 CreaOne 工程规范', () => {
  const rawManifest = loadManifest(motionPluginDir);
  const parsed = pluginManifestSchema.safeParse(rawManifest);
  assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
  assert.equal(rawManifest.id, MOTION_ANIMATION_PLUGIN_ID);
  assert.equal(rawManifest.skills.length, 1);
  assert.equal(rawManifest.skills[0].path, 'SKILL.md');
  assert.equal(rawManifest.skills[0].scene, 'coding');
  assert.equal(rawManifest.mcpServers ?? undefined, undefined, '不应默认配置 MCP 服务器');
  assert.ok(rawManifest.skills[0].description.length <= 160, '目录简介不应超过预算截断长度');

  const body = readFileSync(join(motionPluginDir, 'SKILL.md'), 'utf8');
  const notice = readFileSync(join(motionPluginDir, 'NOTICE.md'), 'utf8');
  const license = readFileSync(join(motionPluginDir, 'LICENSE'), 'utf8');

  // 校验许可证与来源信息完整保留
  assert.match(license, /^MIT License/mu);
  assert.match(license, /Copyright \(c\) Motion \(Matt Perry, https:\/\/motion\.dev\)/u);
  assert.match(notice, /motiondivision\/ai-kit/u);
  assert.match(notice, /motion\.dev\/docs\/ai-kit/u);
  assert.match(notice, /v14\.5\.0/u);
  assert.match(notice, /293de53a125d2f1626a5a315fe33d99b0b5349a6/u);
  assert.match(notice, /MIT/u);
  assert.match(notice, /Motion\+/u);

  // 校验 6 条 CreaOne 动效工程规范均完整落地
  for (const requirement of [
    '简单交互优先 CSS',
    '过度弹跳',
    'transform',
    'opacity',
    '流式消息',
    '高频状态更新',
    '长列表',
    '虚拟滚动',
    '审批条',
    '禁止持续布局动画',
    '滚动锚点',
    '果冻屏',
    'prefers-reduced-motion',
    '浅色/深色主题',
    '窄窗口',
    'Windows 高 DPI',
    'package.json',
    'LazyMotion',
    '绝不全局安装',
    '不自动安装依赖',
    '不授予也不扩大工具权限',
    'motion/react',
    'motion-v',
  ]) {
    assert.match(body, new RegExp(requirement.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'), requirement);
  }

  // 主 Skill 不包含外链、不依赖付费服务、不示范旧版错误导入语句
  assert.doesNotMatch(body, /https?:\/\//iu);
  assert.doesNotMatch(body, /from\s+['"]framer-motion['"]/iu);
  assert.doesNotMatch(body, /motion:\/\/skills|search-motion-docs|generate-css-easing|motionscore/iu);

  // 校验 4 份只读参考文件存在并在 SKILL.md 中引用
  for (const file of [
    'css-or-motion.md',
    'react-patterns.md',
    'vue-and-vanilla.md',
    'performance-and-stability.md',
  ]) {
    assert.ok(existsSync(join(motionPluginDir, 'references', file)), file);
    assert.match(body, new RegExp('references/' + file.replaceAll('.', '\\.'), 'u'));
  }

  // 确认全局仓库未安装 motion 运行库，打包规则自动覆盖 builtin 资源
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  const rendererPkg = JSON.parse(readFileSync(join(repoRoot, 'renderer', 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies?.motion, undefined);
  assert.equal(rendererPkg.dependencies?.motion, undefined);
  const builder = readFileSync(join(repoRoot, 'electron-builder.yml'), 'utf8');
  assert.match(builder, /- assets\/builtin\/\*\*\/\*/u);
  assert.match(builder, /- assets\/builtin\/\*\*\/\*[\s\S]*asarUnpack/u);
});

test('离线发现、旧库升级、重复加载与打包解压路径均正常工作，禁用与常驻状态重启保留', t => {
  const root = tempDir(t, 'creaone-motion-skill-loader-');
  const home = join(root, 'data');
  mkdirSync(home);
  let store = new Store(home);
  after(t, () => store.close());
  let loader = new PluginLoader(store, host, home, repoRoot);
  const first = loader.reload();
  const plugin = first.plugins.find(item => item.id === MOTION_ANIMATION_PLUGIN_ID);
  const found = first.skills.filter(item => item.pluginId === MOTION_ANIMATION_PLUGIN_ID);
  assert.equal(plugin?.source, 'builtin');
  assert.equal(plugin?.status, 'ready');
  assert.equal(found.length, 1);
  assert.equal(found[0].enabled, true);
  assert.equal(found[0].always, false);
  assert.equal(found[0].match?.anyScene, true);
  assert.match(found[0].contentMd, new RegExp(SKILL_BODY_MARKER, 'u'));

  const skillId = found[0].id;
  loader.reload();
  loader.reload();
  assert.equal(store.extensions().skills.filter(item => item.pluginId === MOTION_ANIMATION_PLUGIN_ID).length, 1);

  store.setSkillEnabled(skillId, false, undefined, true);
  store.close();
  store = new Store(home);
  loader = new PluginLoader(store, host, home, repoRoot);
  const restarted = loader.reload();
  const retained = restarted.skills.find(item => item.id === skillId);
  assert.equal(retained?.enabled, false);
  assert.equal(retained?.always, true);

  // 模拟正式打包 app.asar + app.asar.unpacked 离线加载
  const pkgRoot = tempDir(t, 'creaone-motion-skill-packaged-');
  const pkgHome = join(pkgRoot, 'data');
  const archive = join(pkgRoot, 'resources', 'app.asar');
  const unpacked = join(pkgRoot, 'resources', 'app.asar.unpacked');
  mkdirSync(pkgHome);
  mkdirSync(join(archive, 'assets', 'builtin', 'plugins', MOTION_ANIMATION_PLUGIN_ID), { recursive: true });
  writeFileSync(
    join(archive, 'assets', 'builtin', 'plugins', MOTION_ANIMATION_PLUGIN_ID, 'plugin.json'),
    JSON.stringify({ ...loadManifest(motionPluginDir), version: '9.9.9' }),
  );
  writeFileSync(
    join(archive, 'assets', 'builtin', 'plugins', MOTION_ANIMATION_PLUGIN_ID, 'SKILL.md'),
    '不应从 ASAR 虚拟路径读取',
  );
  cpSync(motionPluginDir, join(unpacked, 'assets', 'builtin', 'plugins', MOTION_ANIMATION_PLUGIN_ID), { recursive: true });
  const pkgStore = new Store(pkgHome);
  after(t, () => pkgStore.close());
  const pkgLoader = new PluginLoader(pkgStore, host, pkgHome, archive);
  const loaded = pkgLoader.reload();
  assert.equal(loaded.plugins.find(item => item.id === MOTION_ANIMATION_PLUGIN_ID)?.version, '1.0.0');
  assert.match(loaded.skills.find(item => item.pluginId === MOTION_ANIMATION_PLUGIN_ID)?.contentMd ?? '', new RegExp(SKILL_BODY_MARKER, 'u'));
});

test('Motion Skill 自动匹配覆盖动效与性能场景，并严防普通编码/聊天/办公/视频误触发', () => {
  const motionManifest = loadManifest(motionPluginDir);
  const motion = motionManifest.skills[0];

  const positiveCases = [
    '/motion 帮我设计弹窗的入场和退场动画',
    '帮我给这个按钮加上微交互和按压反馈',
    '请优化这个侧栏展开折叠的过渡动画，感觉掉帧卡顿',
    '给 React 列表加一个 Motion 弹簧动画和 layoutId 标签切换',
    '把项目里的 framer-motion 迁移到 motion/react',
    '排查流式消息出现的果冻屏和上下跳动问题',
    '审查页面里的 CSS transition 和 @keyframes 动画性能',
    '尊重 prefers-reduced-motion，补充减少动效支持',
    '给 Vue 组件用 motion-v 做拖拽排序动画',
    'optimize animation performance and eliminate layout thrashing',
    'add a smooth micro-interaction for this modal with AnimatePresence',
    'upgrade framer-motion to motion/react',
    '实现一个轻量的 hover 和淡入淡出过渡',
    '请为登录权限设置弹窗优化微交互',
    '优化 API 请求过程的按钮加载动效',
    '给接口报错提示条加一个轻量淡入淡出过渡',
    '给标签页切换加一个克制的弹簧动效，不要过度弹跳',
    '给这个 PPT 做一个在线 Web 预览页，用 motion/react 做切换动效',
    '侧栏展开收起效果',
    '按钮悬停效果',
    '优化卡片的 hover 效果与按压反馈',
    '弹窗淡入淡出效果',
  ];
  for (const text of positiveCases) {
    assert.equal(matchesSkillIntent(motion, text), true, `应命中 Motion Skill：${text}`);
  }

  const negativeCases = [
    '',
    '你好，今天帮我梳理一下待办事项',
    '总结一下这篇技术文章的核心要点',
    '修复登录接口的空指针异常',
    '优化 SQL 查询性能，添加复合索引',
    '审查这个 React 组件的权限逻辑和鉴权流程',
    '把状态管理从 Redux 迁移到 Zustand',
    '修复分页查询的边界 bug',
    '修复 Java Spring Boot 启动失败',
    '优化 Agent 执行任务的卡顿',
    '修复状态机 transition 转换错误',
    '优化文件拖拽上传逻辑',
    '修复代码折叠功能',
    '不要加按钮悬停效果',
    '给 PPT 幻灯片加展开效果',
    '帮我优化这份 Word 文档的排版，原文不变',
    '给这个 PPT 幻灯片加切换动画和翻页效果',
    '给 PPT 加切换动画。同时优化动画性能',
    '帮我美化 PPTX 演示文稿并调整动画节奏',
    '检查 Excel 工作簿公式和电子表格图表',
    '帮我生成一段 15 秒的产品宣传片视频，带转场动画',
    '用 Remotion 导出一个 1080p 的 MP4 动效视频',
    '给视频剪辑加 slow motion 效果和 motion blur',
    '给片头视频配音和添加 BGM 音效',
    '不要加任何动画，保持静态即可',
    '只做 UI 布局，不做动画',
    '优化按钮过渡，但不要用 framer-motion',
    '别用 framer-motion，直接纯静态渲染',
    '/motion/index.ts',
    '检查 /motion/index.ts 的导出内容',
    '打开 /motion.ts 看一下',
    '请查阅 https://example.com/motion 里的接口说明',
    '打开 src/motion/index.ts 看一下导出内容',
    '给这段报告润色一下，去 AI 味',
  ];
  for (const text of negativeCases) {
    assert.equal(matchesSkillIntent(motion, text), false, `不应误命中 Motion Skill：${text}`);
  }
});

test('手动选择优先、多 Skill 协同去重（含 UI 设计与 Oil UI），且纯动效任务不误加载 UI Skill', () => {
  const motionSkill = manifestToSkill(
    loadManifest(motionPluginDir),
    MOTION_ANIMATION_PLUGIN_ID,
    'MOTION_BODY_CONTENT',
  );
  const uiSkill = manifestToSkill(
    loadManifest(uiPluginDir),
    UI_DESIGN_PLUGIN_ID,
    'UI_BODY_CONTENT',
  );
  const oilUiSkill = {
    id: 'discovered-oil-ui',
    pluginId: null,
    source: 'discovered',
    scene: 'coding',
    name: 'oil-ui 界面设计',
    description: '外部 UI 视觉设计方向与评审规范',
    installPath: null,
    contentMd: 'OIL_UI_BODY_CONTENT',
    enabled: true,
    always: false,
  };
  const enabled = new Set([MOTION_ANIMATION_PLUGIN_ID, UI_DESIGN_PLUGIN_ID]);

  // 手动选择优先级最高（跨场景、压倒办公语境与否定句）
  const explicitOverride = resolveSkillPrompt({
    skills: [motionSkill, uiSkill],
    enabledPluginIds: enabled,
    scene: 'office',
    projectRoot: null,
    explicitSkillIds: [motionSkill.id, motionSkill.id],
    userText: '仅优化 Word 文档排版，不要加动画',
  });
  assert.deepEqual(explicitOverride.includedIds, [motionSkill.id]);
  assert.match(explicitOverride.prompt, /MOTION_BODY_CONTENT/u);
  assert.doesNotMatch(explicitOverride.prompt, new RegExp(COORDINATION_MARKER, 'u'));

  // 渐进式加载：普通对话不预先自动注入正文；仅显式选择（或模型通过 load_skill 按需加载）时注入正文并附协同分工提示
  const dualAuto = resolveSkillPrompt({
    skills: [motionSkill, uiSkill],
    enabledPluginIds: enabled,
    scene: 'coding',
    projectRoot: null,
    userText: '重构这个设置页面的布局，并优化展开折叠动画性能',
  });
  assert.deepEqual(dualAuto.includedIds, []);
  assert.deepEqual(new Set(dualAuto.catalogIds), new Set([uiSkill.id, motionSkill.id]));
  assert.doesNotMatch(dualAuto.prompt, /UI_BODY_CONTENT|MOTION_BODY_CONTENT/u);

  const dualExplicit = resolveSkillPrompt({
    skills: [motionSkill, uiSkill],
    enabledPluginIds: enabled,
    scene: 'coding',
    projectRoot: null,
    explicitSkillIds: [uiSkill.id, motionSkill.id],
    userText: '重构这个设置页面的布局，并优化展开折叠动画性能',
  });
  assert.deepEqual(new Set(dualExplicit.includedIds), new Set([uiSkill.id, motionSkill.id]));
  assert.match(dualExplicit.prompt, new RegExp(COORDINATION_MARKER, 'u'));
  assert.match(dualExplicit.prompt, /UI_BODY_CONTENT/u);
  assert.match(dualExplicit.prompt, /MOTION_BODY_CONTENT/u);

  // 与外部 oil-ui Skill 同时选择时同样触发协同分工说明
  const withOilUi = resolveSkillPrompt({
    skills: [motionSkill, oilUiSkill],
    enabledPluginIds: enabled,
    scene: 'coding',
    projectRoot: null,
    explicitSkillIds: [oilUiSkill.id, motionSkill.id],
    userText: '设计并实现带微交互过渡的新卡片组件',
  });
  assert.deepEqual(withOilUi.includedIds, [oilUiSkill.id, motionSkill.id]);
  assert.match(withOilUi.prompt, new RegExp(COORDINATION_MARKER, 'u'));

  // 渐进式加载：普通对话均只进入稳定轻量目录，不提前自动注入任何正文
  const perfOnly = resolveSkillPrompt({
    skills: [motionSkill, uiSkill],
    enabledPluginIds: enabled,
    scene: 'coding',
    projectRoot: null,
    userText: '排查动画掉帧，优化动画性能',
  });
  assert.deepEqual(perfOnly.includedIds, []);
  assert.deepEqual(new Set(perfOnly.catalogIds), new Set([uiSkill.id, motionSkill.id]));
  assert.doesNotMatch(perfOnly.prompt, /UI_BODY_CONTENT|MOTION_BODY_CONTENT/u);
  assert.doesNotMatch(perfOnly.prompt, new RegExp(COORDINATION_MARKER, 'u'));

  // 只做 UI 布局、不做动画时，辅助匹配亦只命中 UI 而非 Motion，且不预先注入正文
  assert.equal(matchesSkillIntent(uiSkill, '只做 UI 布局，不做动画'), true);
  assert.equal(matchesSkillIntent(motionSkill, '只做 UI 布局，不做动画'), false);
  const uiOnlyNoAnim = resolveSkillPrompt({
    skills: [motionSkill, uiSkill],
    enabledPluginIds: enabled,
    scene: 'coding',
    projectRoot: null,
    userText: '只做 UI 布局，不做动画',
  });
  assert.deepEqual(uiOnlyNoAnim.includedIds, []);
  assert.doesNotMatch(uiOnlyNoAnim.prompt, /MOTION_BODY_CONTENT|UI_BODY_CONTENT/u);
  assert.doesNotMatch(uiOnlyNoAnim.prompt, new RegExp(COORDINATION_MARKER, 'u'));

  // 否定局部视觉属性（不要改配色）不撤回辅助匹配
  assert.equal(matchesSkillIntent(uiSkill, '重构设置页面，不要改配色'), true);
  const uiKeepColor = resolveSkillPrompt({
    skills: [motionSkill, uiSkill],
    enabledPluginIds: enabled,
    scene: 'coding',
    projectRoot: null,
    userText: '重构设置页面，不要改配色',
  });
  assert.deepEqual(uiKeepColor.includedIds, []);
  assert.ok(uiKeepColor.catalogIds.includes(uiSkill.id));
});

async function startApi(t, options = {}) {
  const home = tempDir(t, 'creaone-motion-skill-runtime-');
  const runtime = await startRuntime({ host: createKeychain(), home, ...options });
  after(t, () => runtime.close());
  const api = async (path, method = 'GET', body) => {
    const response = await fetch(runtime.config.baseUrl + path, {
      method,
      headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const result = await response.json();
    assert.equal(result.code, 0, path + ' ' + result.message);
    return result.data;
  };
  const waitTurn = async (sessionId, turnId, expected = 'turn_completed') => {
    for (let attempt = 0; attempt < 300; attempt++) {
      const events = await api('/sessions/' + sessionId + '/events');
      const terminal = events.find(event => event.payload.turnId === turnId &&
        (event.type === 'turn_completed' || event.type === 'turn_error'));
      if (terminal) {
        assert.equal(terminal.type, expected, JSON.stringify(terminal.payload));
        return terminal;
      }
      await new Promise(resolveDelay => setTimeout(resolveDelay, 20));
    }
    assert.fail('轮次未结束');
  };
  return { runtime, api, waitTurn };
}

test('正常会话不注入正文也不增加工具定义负担；开关插件前后工具清单完全一致', { timeout: 40_000 }, async t => {
  const fake = await startFakeModel({ respond({ write }) {
    write({ content: '已完成' }, 'stop');
    return true;
  } });
  after(t, () => fake.close());
  const { api, waitTurn } = await startApi(t);
  await api('/models', 'POST', {
    name: '模拟', apiType: 'openai-compatible', baseUrl: fake.baseUrl, apiKey: 'magpie',
    models: ['group/test'], isDefault: true,
  });
  const session = await api('/sessions', 'POST', { workspaceId: 'personal', scene: 'coding' });
  const bodyFor = content => fake.contexts.findLast(body =>
    body.messages.some(message => message.role === 'user' && message.content === content));
  const systemFor = content => bodyFor(content)?.messages.find(message => message.role === 'system')?.content ?? '';
  const toolNamesFor = content => (bodyFor(content)?.tools ?? []).map(item => item.function?.name).sort();

  const normalText = '修复登录接口的空指针异常';
  const normal = await api('/sessions/' + session.id + '/messages', 'POST', { content: normalText });
  await waitTurn(session.id, normal.turnId);
  const normalSystem = systemFor(normalText);
  assert.match(normalSystem, /Motion 动效设计/u);
  assert.doesNotMatch(normalSystem, new RegExp(SKILL_BODY_MARKER, 'u'));
  assert.doesNotMatch(normalSystem, new RegExp(RULE_MARKER, 'u'));
  const toolsWithMotionEnabled = toolNamesFor(normalText);

  await api('/extensions/plugins/' + MOTION_ANIMATION_PLUGIN_ID, 'PATCH', { enabled: false });
  const disabledText = '再次排查登录接口超时问题';
  const disabled = await api('/sessions/' + session.id + '/messages', 'POST', { content: disabledText });
  await waitTurn(session.id, disabled.turnId);
  const toolsWithMotionDisabled = toolNamesFor(disabledText);
  assert.deepEqual(toolsWithMotionEnabled, toolsWithMotionDisabled);
});

test('内置与外部 Agent、切换引擎、排队与重发均完整保留并按需注入 Motion Skill', { timeout: 40_000 }, async t => {
  const hold = Promise.withResolvers();
  const fakeModel = await startFakeModel({ async respond({ task, write }) {
    if (task === '占用中的首轮') await hold.promise;
    write({ content: '已完成' }, 'stop');
    return true;
  } });
  after(t, async () => {
    hold.resolve();
    await fakeModel.close();
  });

  const captured = [];
  const fakeHarness = (id, kind) => ({
    id, name: id, ...(kind ? { kind } : {}),
    async probe(config) {
      return { id, name: id, defaultModel: config.defaultModel || 'fake',
        models: [{ id: 'fake', label: 'Fake', contextWindow: 128_000 }] };
    },
    async run(request, callbacks) {
      captured.push({ id, prompt: turnPrompt(request), append: request.systemAppend ?? '', input: request.input.content });
      callbacks.bind(id + '-thread');
      callbacks.delivered?.();
      callbacks.emit('text_delta', { delta: '已完成' });
    },
  });
  const adapters = [fakeHarness('claude-code'), fakeHarness('codex'), fakeHarness('opencode', 'acp'), fakeHarness('pi')];
  const { api, waitTurn } = await startApi(t, { externalHarnesses: adapters });
  await api('/models', 'POST', {
    name: '模拟', apiType: 'openai-compatible', baseUrl: fakeModel.baseUrl, apiKey: 'magpie',
    models: ['group/test'], isDefault: true,
  });
  for (const adapter of adapters) {
    await api('/harnesses/' + adapter.id + '/config', 'PATCH', { executablePath: process.execPath, defaultModel: 'fake' });
  }
  const extensions = await api('/extensions');
  const motionSkill = extensions.skills.find(item => item.pluginId === MOTION_ANIMATION_PLUGIN_ID);
  assert.ok(motionSkill?.enabled);

  const session = await api('/sessions', 'POST', { workspaceId: 'personal', scene: 'coding' });
  const route = '/sessions/' + session.id;
  const systemFor = content => fakeModel.contexts.findLast(body =>
    body.messages.some(message => message.role === 'user' && message.content === content))
    ?.messages.find(message => message.role === 'system')?.content ?? '';

  // 1) 内置 Agent 排队发送保留 skillIds，不污染后续未选轮次
  const busy = await api(route + '/messages', 'POST', { content: '占用中的首轮' });
  const queued = await api(route + '/queue', 'POST', {
    content: '排队中的普通任务但显式选择 Motion', skillIds: [motionSkill.id],
  });
  assert.deepEqual(queued.items.at(-1).input.skillIds, [motionSkill.id]);
  hold.resolve();
  await waitTurn(session.id, busy.turnId);
  let queuedTurnId;
  for (let attempt = 0; attempt < 300 && !queuedTurnId; attempt++) {
    const events = await api(route + '/events');
    queuedTurnId = events.find(event => event.type === 'user_message' &&
      event.payload.content === '排队中的普通任务但显式选择 Motion')?.payload.turnId;
    if (!queuedTurnId) await new Promise(resolveDelay => setTimeout(resolveDelay, 20));
  }
  assert.ok(queuedTurnId);
  await waitTurn(session.id, queuedTurnId);
  assert.match(systemFor('排队中的普通任务但显式选择 Motion'), new RegExp(RULE_MARKER, 'u'));

  // 2) 切换引擎至各外部 Agent 后发送仍保留并注入 Motion Skill（含参考目录）
  for (const adapter of adapters) {
    await api(route + '/harness', 'POST', { harnessId: adapter.id });
    const text = '切换引擎后携带 Motion-' + adapter.id;
    const sent = await api(route + '/messages', 'POST', { content: text, skillIds: [motionSkill.id] });
    await waitTurn(session.id, sent.turnId);
    const call = captured.find(item => item.id === adapter.id && item.input === text);
    assert.ok(call, adapter.id);
    assert.match(call.append, new RegExp(RULE_MARKER, 'u'));
    assert.match(call.prompt, /只读参考目录/u);

    const followUpText = '后续普通问答-' + adapter.id;
    const followUp = await api(route + '/messages', 'POST', { content: followUpText });
    await waitTurn(session.id, followUp.turnId);
    const followCall = captured.find(item => item.id === adapter.id && item.input === followUpText);
    assert.ok(followCall, adapter.id);
    assert.doesNotMatch(followCall.prompt, new RegExp(SKILL_BODY_MARKER, 'u'));
    assert.doesNotMatch(followCall.prompt, new RegExp(RULE_MARKER, 'u'));
  }

  // 3) 模拟重发历史消息（从已落库 user_message 读取 skillIds 再次发送）
  const storedEvents = await api(route + '/events');
  const originalUserEvent = storedEvents.find(event =>
    event.type === 'user_message' && event.payload.content === '切换引擎后携带 Motion-codex');
  assert.deepEqual(originalUserEvent?.payload.skillIds, [motionSkill.id]);
  const resendText = '重发任务携带历史 skillIds';
  const resend = await api(route + '/messages', 'POST', {
    harnessId: 'codex',
    content: resendText,
    skillIds: originalUserEvent.payload.skillIds,
  });
  await waitTurn(session.id, resend.turnId);
  const resendCall = captured.find(item => item.id === 'codex' && item.input === resendText);
  assert.ok(resendCall);
  assert.match(resendCall.prompt, new RegExp(RULE_MARKER, 'u'));
});
