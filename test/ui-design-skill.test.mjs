import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createKeychain } from '../electron/keychain.ts';
import { matchesSkillIntent, resolveSkillPrompt, skillHandles, UI_DESIGN_PLUGIN_ID } from '../src/runtime/skill-prompt.ts';
import { createLoadSkillToolSpec, SkillOutputBudget } from '../src/runtime/skill-tools.ts';
import { turnPrompt } from '../src/runtime/harnesses/types.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { Store } from '../src/storage/db.ts';
import { PluginLoader } from '../src/tools/plugin-loader.ts';
import { startFakeModel } from './fixtures/fake-model.mjs';
import { stream } from '../scripts/verify-smoke.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pluginDir = join(repoRoot, 'assets', 'builtin', 'plugins', UI_DESIGN_PLUGIN_ID);
const host = { encrypt: value => Buffer.from(value).toString('base64'), decrypt: value => Buffer.from(value, 'base64').toString() };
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

function skill(overrides = {}) {
  return {
    id: 'skill', pluginId: null, source: 'builtin', scene: 'coding', name: '技能',
    description: '', installPath: null, contentMd: '技能正文', enabled: true, always: false, ...overrides,
  };
}

function uiManifestSkill() {
  const manifest = JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8'));
  return manifest.skills[0];
}

test('内置 UI Skill 资产保留四步流程、关键工程约束、MIT 许可与固定来源', () => {
  const manifest = JSON.parse(readFileSync(join(pluginDir, 'plugin.json'), 'utf8'));
  const body = readFileSync(join(pluginDir, 'SKILL.md'), 'utf8');
  const notice = readFileSync(join(pluginDir, 'NOTICE.md'), 'utf8');
  const license = readFileSync(join(pluginDir, 'LICENSE'), 'utf8');
  assert.equal(manifest.id, UI_DESIGN_PLUGIN_ID);
  assert.equal(manifest.skills.length, 1);
  assert.equal(manifest.skills[0].path, 'SKILL.md');
  assert.equal(manifest.skills[0].scene, 'coding');
  for (const heading of ['布局秩序', '视觉降噪', '图标与图表', '排版、文案与状态']) assert.match(body, new RegExp(heading));
  for (const rule of ['4px/8px', '不引入重复组件库', '减少动效', '不得改变业务逻辑', '用户主动滚动', '不得声称验收通过']) {
    assert.match(body, new RegExp(rule));
  }
  assert.doesNotMatch(body, /figma|https?:\/\//iu);
  assert.match(license, /^MIT License/mu);
  assert.match(license, /Copyright \(c\) 2026 吴哲轩Chris/u);
  assert.match(notice, /tinydesign-wq\/chris-skills/u);
  assert.match(notice, /16a248fb9cab6c9ebb033fe638c5f867304c4d50/u);
  assert.match(notice, /MIT/u);
  for (const file of [
    'design-system-and-layout.md', 'components-and-dynamic-layout.md',
    'charts-copy-accessibility.md', 'visual-verification.md',
  ]) {
    assert.ok(existsSync(join(pluginDir, 'references', file)), file);
    assert.match(body, new RegExp('references/' + file.replaceAll('.', '\\.')));
  }
  const builder = readFileSync(join(repoRoot, 'electron-builder.yml'), 'utf8');
  assert.match(builder, /- assets\/builtin\/\*\*\/\*/u);
  assert.match(builder, /- assets\/builtin\/\*\*\/\*[\s\S]*asarUnpack/u);
});

test('新装与旧库升级都能发现内置 Skill，重复扫描不重复，禁用后重启仍保留', t => {
  if (process.env.CREAONE_PLATFORM_FAILURE_DRILL === 'failure-ui-skill') {
    throw new Error('1.3.9 回归模拟：Windows 重启后内置 UI Skill 丢失');
  }
  const root = tempDir(t, 'creaone-ui-skill-loader-');
  const home = join(root, 'data');
  mkdirSync(home);
  let store = new Store(home);
  after(t, () => store.close());
  assert.equal(store.extensions().plugins.some(plugin => plugin.id === UI_DESIGN_PLUGIN_ID), false);
  const local = store.saveSkill({ name: '我的自定义技能', scene: 'coding', contentMd: '不要覆盖我' });
  let loader = new PluginLoader(store, host, home, repoRoot);
  const first = loader.reload();
  const plugin = first.plugins.find(item => item.id === UI_DESIGN_PLUGIN_ID);
  const found = first.skills.filter(item => item.pluginId === UI_DESIGN_PLUGIN_ID);
  assert.equal(plugin.source, 'builtin');
  assert.equal(plugin.enabled, true);
  assert.equal(plugin.status, 'ready');
  assert.equal(found.length, 1);
  const skillId = found[0].id;
  assert.equal(found[0].enabled, true);
  assert.equal(found[0].always, false);
  assert.equal(found[0].match.anyScene, true);
  assert.match(found[0].contentMd, /UI 设计与精修/u);

  loader.reload();
  loader.reload();
  const repeated = store.extensions();
  assert.equal(repeated.skills.filter(item => item.pluginId === UI_DESIGN_PLUGIN_ID).length, 1);
  assert.equal(repeated.skills.find(item => item.id === skillId).id, skillId);
  assert.equal(repeated.skills.find(item => item.id === local.id).contentMd, '不要覆盖我');

  // 常驻与启用状态属于用户设置：重复加载插件不得把它们重置回默认值。
  store.setSkillEnabled(skillId, false, undefined, true);
  store.close();
  store = new Store(home);
  loader = new PluginLoader(store, host, home, repoRoot);
  const restarted = loader.reload();
  assert.equal(restarted.skills.find(item => item.id === skillId).enabled, false);
  assert.equal(restarted.skills.find(item => item.id === skillId).always, true);
  assert.equal(restarted.skills.filter(item => item.pluginId === UI_DESIGN_PLUGIN_ID).length, 1);
  assert.equal(store.extensions().skills.find(item => item.id === local.id).always, false);
});

test('UI Skill 通过插件清单声明的通用匹配规则自动触发，不因前端、业务或普通代码任务触发', () => {
  const ui = uiManifestSkill();
  for (const text of [
    '帮我做一个设置页面，界面更精致', '把设置页美化一下', '重构这个 React 组件的布局和视觉样式',
    '优化这个弹窗的间距和视觉层次', '评审这个界面的可访问性', 'redesign the settings page', 'review this UI',
    '创建一个设置页面', '实现登录页面', 'build a dashboard',
    '新建仪表盘页面', '创建一个查询页面', 'create a query page', '请审查 UI 的配色',
    '不要改 UI，但需要创建设置页面', "don't change the UI, build a dashboard",
    '不要改 UI 但要创建页面', "don't touch the UI but build a dashboard",
    '创建一个登录页面并修复后端接口', "build a dashboard and fix the backend API",
  ]) assert.equal(matchesSkillIntent(ui, text), true, text);
  for (const text of [
    '', '前端开发', '修复后端代码的登录接口', '查看这个项目的代码', '优化 API 响应速度',
    '设计数据库表结构', '审查这个 React 组件的权限逻辑', '优化这个页面的加载速度',
    'fix the backend API', 'review the component permission logic',
    '不要改 UI，只修复后端登录接口', '不改页面样式，只处理接口',
    '不要改 UI 视觉风格', '不要修复按钮的可访问性', '重构这个组件的权限逻辑',
    '实现页面查询接口',
    '请审查 UI 的权限逻辑', '实现分页查询', 'create an API for the dashboard',
    '实现列表分页查询', '审查登录页的鉴权逻辑', '修复弹窗的关闭逻辑',
    'implement an API for the settings page',
    "don't change the UI, only fix the backend login API", 'without changing the page, fix the permission logic',
    "don't fix UI accessibility",
    '审查分页查询', '优化分页查询的响应速度',
  ]) assert.equal(matchesSkillIntent(ui, text), false, text);
});

test('统一解析器：目录简介常驻上下文，仅显式选择、明确匹配或常驻加载正文', () => {
  const alpha = skill({ id: 'alpha', scene: 'review', name: 'Alpha', description: 'Alpha 简介', contentMd: 'ALPHA_RULE' });
  const beta = skill({ id: 'beta', scene: 'office', name: 'Beta', description: 'Beta 简介', contentMd: 'BETA_RULE' });
  const sceneSkill = skill({ id: 'scene', scene: 'coding', name: 'Scene', description: 'Scene 简介', contentMd: 'SCENE_RULE' });
  const ui = skill({
    id: 'ui', pluginId: UI_DESIGN_PLUGIN_ID, scene: 'coding', name: 'UI 设计与精修', description: '界面设计与精修',
    contentMd: 'UI_RULE', match: uiManifestSkill().match,
  });
  const disabledUi = { ...ui, id: 'ui-off', enabled: false };
  const projectRoot = join(repoRoot, '.tmp-project');
  const inside = skill({ id: 'project-in', source: 'project', scene: 'coding', name: '项目内', description: '项目内简介',
    installPath: join(projectRoot, '.creaone', 'skills', 'in', 'SKILL.md'), contentMd: 'PROJECT_IN' });
  const outside = skill({ id: 'project-out', source: 'project', scene: 'coding', name: '项目外', description: '项目外简介',
    installPath: join(repoRoot, 'other-project', 'skills', 'out', 'SKILL.md'), contentMd: 'PROJECT_OUT' });
  const all = [alpha, beta, sceneSkill, ui, disabledUi, inside, outside];
  const enabled = new Set([UI_DESIGN_PLUGIN_ID]);

  const explicit = resolveSkillPrompt({
    skills: all, enabledPluginIds: enabled, scene: 'office', projectRoot,
    explicitSkillIds: ['beta', 'alpha', 'beta'], userText: '普通后端任务',
  });
  assert.deepEqual(explicit.includedIds, ['beta', 'alpha']);
  assert.ok(explicit.prompt.indexOf('BETA_RULE') < explicit.prompt.indexOf('ALPHA_RULE'));
  assert.doesNotMatch(explicit.prompt, /SCENE_RULE|UI_RULE/u);
  assert.deepEqual(explicit.catalogIds, ['ui']);

  // 场景只筛选候选：coding 场景的普通后端任务不加载任何正文，只注入相关候选的目录简介。
  const auto = resolveSkillPrompt({
    skills: all, enabledPluginIds: enabled, scene: 'coding', projectRoot, userText: '修复后端 API 的登录接口',
  });
  assert.deepEqual(auto.includedIds, []);
  assert.deepEqual(auto.omitted, []);
  assert.deepEqual([...auto.catalogIds].sort(), ['project-in', 'scene', 'ui']);
  assert.match(auto.prompt, /Scene 简介/u);
  assert.match(auto.prompt, /项目内简介/u);
  assert.doesNotMatch(auto.prompt, /SCENE_RULE|PROJECT_IN|UI_RULE|PROJECT_OUT/u);

  // 渐进式加载：即使匹配 UI 关键词也不提前注入正文，仅列入稳定目录供模型按需调用 load_skill。
  const uiAuto = resolveSkillPrompt({
    skills: all, enabledPluginIds: enabled, scene: 'office', projectRoot,
    userText: '重构这个设置页面的布局和视觉样式',
  });
  assert.deepEqual(uiAuto.includedIds, []);
  assert.deepEqual([...uiAuto.catalogIds].sort(), ['beta', 'ui']);
  assert.doesNotMatch(uiAuto.prompt, /UI_RULE|BETA_RULE/u);
  assert.match(uiAuto.prompt, /load_skill/u);

  const uiExplicit = resolveSkillPrompt({
    skills: all, enabledPluginIds: enabled, scene: 'office', projectRoot,
    explicitSkillIds: ['ui'], userText: '普通后端任务',
  });
  assert.deepEqual(uiExplicit.includedIds, ['ui']);
  assert.match(uiExplicit.prompt, /不能绕过审批/u);
  assert.doesNotMatch(uiExplicit.prompt, /BETA_RULE/u);

  const disabledResult = resolveSkillPrompt({
    skills: all, enabledPluginIds: enabled, scene: 'coding', projectRoot,
    explicitSkillIds: ['ui-off'], userText: '',
  });
  assert.equal(disabledResult.includedIds.includes('ui-off'), false);
  assert.equal(disabledResult.unavailable[0].reason, 'disabled');
  assert.match(disabledResult.prompt, /未加载/u);
  assert.match(disabledResult.prompt, /禁用/u);
  assert.doesNotMatch(disabledResult.prompt, /UI_RULE/u);
  const pluginOff = resolveSkillPrompt({
    skills: [ui], enabledPluginIds: new Set(), scene: 'coding', projectRoot,
    explicitSkillIds: ['ui'], userText: '',
  });
  assert.equal(pluginOff.includedIds.includes('ui'), false);
  assert.equal(pluginOff.unavailable[0].reason, 'plugin-disabled');
  assert.match(pluginOff.prompt, /插件/u);
  assert.doesNotMatch(pluginOff.prompt, /UI_RULE/u);
  const missing = resolveSkillPrompt({
    skills: all, enabledPluginIds: enabled, scene: 'coding', projectRoot,
    explicitSkillIds: ['missing-skill'], userText: '',
  });
  assert.equal(missing.unavailable[0].reason, 'missing');
  assert.match(missing.prompt, /不存在/u);
  const outsideProject = resolveSkillPrompt({
    skills: all, enabledPluginIds: enabled, scene: 'coding', projectRoot,
    explicitSkillIds: ['project-out'], userText: '',
  });
  assert.equal(outsideProject.unavailable[0].reason, 'project-scope');
  assert.match(outsideProject.prompt, /项目范围/u);
  assert.doesNotMatch(outsideProject.prompt, /PROJECT_OUT/u);

  const first = skill({ id: 'first', name: 'First', contentMd: 'A'.repeat(80), always: true });
  const second = skill({ id: 'second', name: 'Second', contentMd: 'B'.repeat(80), always: true });
  const budget = resolveSkillPrompt({
    skills: [first, second], enabledPluginIds: new Set(), scene: 'coding', projectRoot,
    userText: '', budgetChars: 100,
  });
  assert.deepEqual(budget.includedIds, ['first']);
  assert.equal(budget.omitted[0].id, 'second');
  assert.equal(budget.omitted[0].reason, 'budget');
  assert.match(budget.prompt, /A{80}/u);
  assert.doesNotMatch(budget.prompt, /B/u);
  assert.throws(() => resolveSkillPrompt({
    skills: [first, second], enabledPluginIds: new Set(), scene: 'coding', projectRoot,
    explicitSkillIds: ['second'], userText: '', budgetChars: 50,
  }), error => error.code === 40001 && /过长/u.test(error.message));
  const explicitWins = resolveSkillPrompt({
    skills: [first, second], enabledPluginIds: new Set(), scene: 'coding', projectRoot,
    explicitSkillIds: ['first'], userText: '', budgetChars: ('### First（first）\n' + 'A'.repeat(80)).length,
  });
  assert.deepEqual(explicitWins.includedIds, ['first']);
  assert.deepEqual(explicitWins.omitted.map(item => item.id), ['second']);
});

test('通用 Skill 默认仅按需加载：场景不直接注入正文，仅点名匹配或显式常驻才加载', () => {
  const body = '发布检查正文-' + 'x'.repeat(11_000);
  const release = skill({
    id: 'release-check', scene: 'coding', name: '发布前检查', description: '发布前逐项检查清单', contentMd: body,
  });
  const enabled = new Set();

  for (const text of ['你好', '修复后端 API', '解释 Java 方法']) {
    const result = resolveSkillPrompt({
      skills: [release], enabledPluginIds: enabled, scene: 'coding', projectRoot: null, userText: text,
    });
    assert.deepEqual(result.includedIds, [], text);
    assert.deepEqual(result.catalogIds, ['release-check'], text);
    assert.match(result.prompt, /- \[release-check\] 发布前检查：发布前逐项检查清单/u);
    assert.doesNotMatch(result.prompt, /发布检查正文/u);
  }

  // 即使文本点名技能，普通对话也仅展示目录并由模型自主决定调用 load_skill，不再关键词自动注入正文。
  const mentioned = resolveSkillPrompt({
    skills: [release], enabledPluginIds: enabled, scene: 'coding', projectRoot: null, userText: '写一份发布前检查清单',
  });
  assert.deepEqual(mentioned.includedIds, []);
  assert.deepEqual(mentioned.catalogIds, ['release-check']);
  assert.doesNotMatch(mentioned.prompt, /发布检查正文/u);

  const negated = resolveSkillPrompt({
    skills: [release], enabledPluginIds: enabled, scene: 'coding', projectRoot: null, userText: '不要使用发布前检查',
  });
  assert.deepEqual(negated.includedIds, []);
  assert.doesNotMatch(negated.prompt, /发布检查正文/u);

  // 场景只筛选候选：非候选场景既不自动加载，也不进入目录；显式选择仍可跨场景加载。
  const otherScene = resolveSkillPrompt({
    skills: [release], enabledPluginIds: enabled, scene: 'office', projectRoot: null, userText: '写一份发布前检查清单',
  });
  assert.deepEqual(otherScene.includedIds, []);
  assert.deepEqual(otherScene.catalogIds, []);
  const crossScene = resolveSkillPrompt({
    skills: [release], enabledPluginIds: enabled, scene: 'office', projectRoot: null,
    explicitSkillIds: ['release-check'], userText: '你好',
  });
  assert.deepEqual(crossScene.includedIds, ['release-check']);
  assert.equal(crossScene.included.length, 1);
  assert.equal(crossScene.included[0].id, 'release-check');
  assert.equal(crossScene.included[0].name, release.name);
  assert.equal(crossScene.included[0].trigger, 'explicit');
  assert.equal(crossScene.included[0].status, 'prepared');
  assert.match(crossScene.included[0].fingerprint ?? '', /^[a-f0-9]{16}$/u);
  assert.match(crossScene.prompt, /发布检查正文/u);

  // 显式常驻：在候选场景内每轮加载正文，不需要点名或手动选择。
  const resident = resolveSkillPrompt({
    skills: [{ ...release, always: true }], enabledPluginIds: enabled, scene: 'coding', projectRoot: null, userText: '你好',
  });
  assert.deepEqual(resident.includedIds, ['release-check']);
  assert.deepEqual(resident.includedIds, ['release-check']);
  assert.equal(resident.included.length, 1);
  assert.equal(resident.included[0].id, 'release-check');
  assert.equal(resident.included[0].name, release.name);
  assert.equal(resident.included[0].trigger, 'always');
  assert.equal(resident.included[0].status, 'prepared');
  assert.match(resident.included[0].fingerprint ?? '', /^[a-f0-9]{16}$/u);
  assert.deepEqual(resident.catalogIds, []);
  assert.match(resident.prompt, /发布检查正文/u);

  const catalogBudget = resolveSkillPrompt({
    skills: [release], enabledPluginIds: enabled, scene: 'coding', projectRoot: null, userText: '你好',
    catalogBudgetChars: 8,
  });
  assert.deepEqual(catalogBudget.catalogIds, []);
  assert.deepEqual(catalogBudget.included, []);
  assert.match(catalogBudget.prompt, /因目录预算未列出/u);
  assert.doesNotMatch(catalogBudget.prompt, /发布检查正文/u);
});

async function startApi(t, options = {}) {
  const home = tempDir(t, 'creaone-ui-skill-runtime-');
  const runtime = await startRuntime({ host: createKeychain(), home, ...options });
  after(t, () => runtime.close());
  const api = async (path, method = 'GET', body) => {
    const response = await fetch(runtime.config.baseUrl + path, {
      method, headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15_000),
    });
    const result = await response.json();
    assert.equal(result.code, 0, path + ' ' + result.message);
    return result.data;
  };
  const raw = async (path, method = 'GET', body) => (await fetch(runtime.config.baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + runtime.config.token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15_000),
  })).json();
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
  const openStream = async sessionId => {
    const controller = new AbortController();
    const response = await fetch(runtime.config.baseUrl + '/sessions/' + sessionId + '/stream', {
      headers: { Authorization: 'Bearer ' + runtime.config.token },
      signal: controller.signal,
    });
    const events = [];
    const collected = (async () => {
      for await (const event of stream(response)) events.push(event);
    })().catch(() => {});
    const close = async () => {
      controller.abort();
      await collected;
    };
    after(t, close);
    return { events, close };
  };
  return { runtime, api, raw, waitTurn, openStream };
}

const SKILL_MARKER = '把界面任务收敛为';
const RULE_MARKER = '不得改变业务逻辑';

test('内置 Agent 的真实模型请求按需注入 Skill，显式跨场景选择优先，关闭后不注入并给出反馈', { timeout: 40_000 }, async t => {
  const fake = await startFakeModel({ respond({ write }) {
    write({ content: '已完成' }, 'stop');
    return true;
  } });
  after(t, () => fake.close());
  const { api, raw, waitTurn, openStream } = await startApi(t);
  await api('/models', 'POST', {
    name: '模拟', apiType: 'openai-compatible', baseUrl: fake.baseUrl, apiKey: 'magpie',
    models: ['group/test'], isDefault: true,
  });
  const extensions = await api('/extensions');
  const uiSkill = extensions.skills.find(item => item.pluginId === UI_DESIGN_PLUGIN_ID);
  assert.ok(uiSkill?.enabled);
  const session = await api('/sessions', 'POST', { workspaceId: 'personal', scene: 'office' });
  const systemFor = content => fake.contexts.findLast(body =>
    body.messages.some(message => message.role === 'user' && message.content === content))
    ?.messages.find(message => message.role === 'system')?.content ?? '';

  // 渐进式加载：普通对话仅注目录，不提前注入完整正文；显式选择时注入正文。
  const auto = await api('/sessions/' + session.id + '/messages', 'POST', {
    content: '重构这个设置页面的布局和视觉样式',
  });
  await waitTurn(session.id, auto.turnId);
  const autoSystem = systemFor('重构这个设置页面的布局和视觉样式');
  assert.match(autoSystem, /load_skill/u);
  assert.doesNotMatch(autoSystem, new RegExp(RULE_MARKER, 'u'));

  const backend = await api('/sessions/' + session.id + '/messages', 'POST', {
    content: '修复后端 API 的登录接口',
  });
  await waitTurn(session.id, backend.turnId);
  const backendSystem = systemFor('修复后端 API 的登录接口');
  assert.doesNotMatch(backendSystem, new RegExp(SKILL_MARKER, 'u'));
  assert.doesNotMatch(backendSystem, new RegExp(RULE_MARKER, 'u'));

  const explicitText = '普通办公任务但显式选择界面技能';
  const explicit = await api('/sessions/' + session.id + '/messages', 'POST', {
    content: explicitText, skillIds: [uiSkill.id],
  });
  await waitTurn(session.id, explicit.turnId);
  assert.match(systemFor(explicitText), new RegExp(RULE_MARKER, 'u'));
  const stored = (await api('/sessions/' + session.id + '/events')).find(event =>
    event.type === 'user_message' && event.payload.content === explicitText);
  assert.deepEqual(stored?.payload.skillIds, [uiSkill.id]);

  await api('/extensions/skills/' + uiSkill.id, 'PATCH', { enabled: false });
  const disabledText = '禁用技能后的显式选择';
  const disabledStream = await openStream(session.id);
  const disabled = await api('/sessions/' + session.id + '/messages', 'POST', {
    content: disabledText, skillIds: [uiSkill.id],
  });
  await waitTurn(session.id, disabled.turnId);
  assert.match(systemFor(disabledText), /未加载/u);
  assert.match(systemFor(disabledText), /禁用/u);
  assert.doesNotMatch(systemFor(disabledText), new RegExp(RULE_MARKER, 'u'));
  let unavailable;
  for (let attempt = 0; attempt < 100 && !unavailable; attempt++) {
    unavailable = disabledStream.events.find(event => event.type === 'skill_unavailable' &&
      event.data.turnId === disabled.turnId);
    if (!unavailable) await new Promise(resolveDelay => setTimeout(resolveDelay, 20));
  }
  assert.deepEqual(unavailable?.data, {
    sessionId: session.id,
    turnId: disabled.turnId,
    skills: [{ id: uiSkill.id, name: uiSkill.name, reason: 'disabled' }],
  });
  // 后台会话切回历史时，未加载提示必须来自落库轮次事件，而不是只依赖实时 SSE。
  const persistedUnavailable = (await api('/sessions/' + session.id + '/events')).filter(event =>
    event.type === 'skill_unavailable' && event.payload?.turnId === disabled.turnId);
  assert.equal(persistedUnavailable.length, 1);
  assert.equal(persistedUnavailable[0].role, 'system');
  assert.deepEqual(persistedUnavailable[0].payload, {
    sessionId: session.id,
    turnId: disabled.turnId,
    skills: [{ id: uiSkill.id, name: uiSkill.name, reason: 'disabled' }],
  });
  await disabledStream.close();

  const plugin = await raw('/extensions/plugins/' + UI_DESIGN_PLUGIN_ID, 'PATCH', { enabled: false });
  assert.equal(plugin.code, 0, plugin.message);
  await api('/extensions/skills/' + uiSkill.id, 'PATCH', { enabled: true });
  const pluginText = '关闭插件后的显式选择';
  const pluginOff = await api('/sessions/' + session.id + '/messages', 'POST', {
    content: pluginText, skillIds: [uiSkill.id],
  });
  await waitTurn(session.id, pluginOff.turnId);
  assert.match(systemFor(pluginText), /未加载/u);
  assert.match(systemFor(pluginText), /插件/u);
  assert.doesNotMatch(systemFor(pluginText), new RegExp(RULE_MARKER, 'u'));
});

test('排队发送保留本轮 skillIds，注入后不会污染后续未选择技能的轮次', { timeout: 40_000 }, async t => {
  const hold = Promise.withResolvers();
  const fake = await startFakeModel({ async respond({ task, write }) {
    if (task === '占用中的第一轮') await hold.promise;
    write({ content: '已完成' }, 'stop');
    return true;
  } });
  after(t, async () => {
    hold.resolve();
    await fake.close();
  });
  const { api, waitTurn } = await startApi(t);
  await api('/models', 'POST', {
    name: '模拟', apiType: 'openai-compatible', baseUrl: fake.baseUrl, apiKey: 'magpie',
    models: ['group/test'], isDefault: true,
  });
  const extensions = await api('/extensions');
  const uiSkill = extensions.skills.find(item => item.pluginId === UI_DESIGN_PLUGIN_ID);
  const session = await api('/sessions', 'POST', { workspaceId: 'personal', scene: 'coding' });
  const route = '/sessions/' + session.id;
  const first = await api(route + '/messages', 'POST', { content: '占用中的第一轮' });
  const queued = await api(route + '/queue', 'POST', {
    content: '排队中的普通后端任务', skillIds: [uiSkill.id],
  });
  assert.deepEqual(queued.items.at(-1).input.skillIds, [uiSkill.id]);
  hold.resolve();
  await waitTurn(session.id, first.turnId);
  let queuedTurnId;
  for (let attempt = 0; attempt < 300 && !queuedTurnId; attempt++) {
    const events = await api(route + '/events');
    queuedTurnId = events.find(event => event.type === 'user_message' &&
      event.payload.content === '排队中的普通后端任务')?.payload.turnId;
    if (!queuedTurnId) await new Promise(resolveDelay => setTimeout(resolveDelay, 20));
  }
  assert.ok(queuedTurnId);
  await waitTurn(session.id, queuedTurnId);
  const systemFor = content => fake.contexts.findLast(body =>
    body.messages.some(message => message.role === 'user' && message.content === content))
    ?.messages.find(message => message.role === 'system')?.content ?? '';
  assert.match(systemFor('排队中的普通后端任务'), new RegExp(RULE_MARKER, 'u'));

  const followUp = await api(route + '/messages', 'POST', { content: '修复后端 API 的登录接口' });
  await waitTurn(session.id, followUp.turnId);
  assert.doesNotMatch(systemFor('修复后端 API 的登录接口'), new RegExp(RULE_MARKER, 'u'));
});

test('Claude Code、Codex、ACP 与 Pi 经会话路由收到同一 Skill 正文，后续未选轮不重复注入', { timeout: 40_000 }, async t => {
  const captured = [];
  const fake = (id, kind) => ({
    id, name: id, ...(kind ? { kind } : {}),
    async probe(config) {
      return { id, name: id, defaultModel: config.defaultModel || 'fake',
        models: [{ id: 'fake', label: 'Fake', contextWindow: 128_000 }] };
    },
    async run(request, callbacks) {
      captured.push({
        id, prompt: turnPrompt(request), append: request.systemAppend ?? '', input: request.input.content,
        externalSessionId: request.externalSessionId, handoffPrefix: request.handoffPrefix ?? '',
      });
      callbacks.bind(id + '-thread');
      callbacks.delivered?.();
      callbacks.emit('text_delta', { delta: '已完成' });
    },
  });
  const adapters = [fake('claude-code'), fake('codex'), fake('opencode', 'acp'), fake('pi')];
  const { api, waitTurn, openStream } = await startApi(t, { externalHarnesses: adapters });
  for (const adapter of adapters) {
    await api('/harnesses/' + adapter.id + '/config', 'PATCH', { executablePath: process.execPath, defaultModel: 'fake' });
  }
  const extensions = await api('/extensions');
  const uiSkill = extensions.skills.find(item => item.pluginId === UI_DESIGN_PLUGIN_ID);
  const session = await api('/sessions', 'POST', { workspaceId: 'personal', scene: 'office' });
  for (const adapter of adapters) {
    const explicitText = '显式选择技能-' + adapter.id;
    const explicit = await api('/sessions/' + session.id + '/messages', 'POST', {
      harnessId: adapter.id, content: explicitText, skillIds: [uiSkill.id],
    });
    await waitTurn(session.id, explicit.turnId);
    const first = captured.find(item => item.id === adapter.id && item.input === explicitText);
    assert.ok(first, adapter.id);
    assert.match(first.append, new RegExp(RULE_MARKER, 'u'));
    assert.match(first.prompt, new RegExp(RULE_MARKER, 'u'));
    assert.match(first.prompt, /只读参考目录/u);

    const followUp = '普通后端任务-' + adapter.id;
    const next = await api('/sessions/' + session.id + '/messages', 'POST', {
      harnessId: adapter.id, content: followUp,
    });
    await waitTurn(session.id, next.turnId);
    const second = captured.find(item => item.id === adapter.id && item.input === followUp);
    assert.ok(second, adapter.id);
    assert.doesNotMatch(second.prompt, new RegExp(SKILL_MARKER, 'u'));
    assert.doesNotMatch(second.prompt, new RegExp(RULE_MARKER, 'u'));
  }
  // 渐进式加载：首次外部请求包含稳定轻量目录；切回已持有目录的原生线程时不重复注入正文或目录。
  const firstOpenCode = captured.find(item => item.id === 'opencode' && item.input === '显式选择技能-opencode');
  assert.match(firstOpenCode.append, /技能目录/u);
  assert.match(firstOpenCode.append, /UI 设计与精修/u);
  const auto = await api('/sessions/' + session.id + '/messages', 'POST', {
    harnessId: 'opencode', content: '优化这个弹窗的间距和视觉层次',
  });
  await waitTurn(session.id, auto.turnId);
  const autoRequest = captured.at(-1);
  assert.equal(autoRequest.id, 'opencode');
  assert.equal(autoRequest.externalSessionId, 'opencode-thread');
  assert.match(autoRequest.handoffPrefix, /引擎交接/u);
  assert.equal(autoRequest.append, '', '切回已持有稳定目录的原生线程时不得重复注入未变化块');
  assert.doesNotMatch(autoRequest.prompt, new RegExp(RULE_MARKER, 'u'));

  await api('/extensions/skills/' + uiSkill.id, 'PATCH', { enabled: false });
  const disabledExternal = '禁用技能后的外部发送';
  const disabledStream = await openStream(session.id);
  const denied = await api('/sessions/' + session.id + '/messages', 'POST', {
    harnessId: 'codex', content: disabledExternal, skillIds: [uiSkill.id],
  });
  await waitTurn(session.id, denied.turnId);
  const deniedPrompt = captured.find(item => item.id === 'codex' && item.input === disabledExternal)?.prompt ?? '';
  assert.match(deniedPrompt, /未加载/u);
  assert.match(deniedPrompt, /禁用/u);
  assert.doesNotMatch(deniedPrompt, new RegExp(RULE_MARKER, 'u'));
  let unavailable;
  for (let attempt = 0; attempt < 100 && !unavailable; attempt++) {
    unavailable = disabledStream.events.find(event => event.type === 'skill_unavailable' &&
      event.data.turnId === denied.turnId);
    if (!unavailable) await new Promise(resolveDelay => setTimeout(resolveDelay, 20));
  }
  assert.deepEqual(unavailable?.data, {
    sessionId: session.id,
    turnId: denied.turnId,
    skills: [{ id: uiSkill.id, name: uiSkill.name, reason: 'disabled' }],
  });
  const persistedDenied = (await api('/sessions/' + session.id + '/events')).filter(event =>
    event.type === 'skill_unavailable' && event.payload?.turnId === denied.turnId);
  assert.equal(persistedDenied.length, 1);
  assert.equal(persistedDenied[0].role, 'system');
  assert.deepEqual(persistedDenied[0].payload, {
    sessionId: session.id,
    turnId: denied.turnId,
    skills: [{ id: uiSkill.id, name: uiSkill.name, reason: 'disabled' }],
  });
  await disabledStream.close();
});

test('通用 Skill 经真实会话默认按需加载，仅明确点名或显式常驻时注入正文', { timeout: 40_000 }, async t => {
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
  const bodyMarker = '发布检查正文标记';
  const created = await api('/extensions/skills', 'POST', {
    name: '发布前检查', scene: 'coding', contentMd: `${bodyMarker}\n${'x'.repeat(11_000)}`,
  });
  assert.deepEqual([created.enabled, created.always], [true, false]);
  const session = await api('/sessions', 'POST', { workspaceId: 'personal', scene: 'coding' });
  const systemFor = content => fake.contexts.findLast(body =>
    body.messages.some(message => message.role === 'user' && message.content === content))
    ?.messages.find(message => message.role === 'system')?.content ?? '';

  for (const text of ['你好', '修复后端 API', '解释 Java 方法']) {
    const turn = await api('/sessions/' + session.id + '/messages', 'POST', { content: text });
    await waitTurn(session.id, turn.turnId);
    const system = systemFor(text);
    assert.doesNotMatch(system, new RegExp(bodyMarker, 'u'), text);
    assert.match(system, /发布前检查/u, text);
    assert.match(system, /load_skill/u, text);
  }

  // 即使文本点名技能，普通对话也仅展示目录而不提前注入正文，由模型按需调用 load_skill。
  const matched = await api('/sessions/' + session.id + '/messages', 'POST', { content: '执行发布前检查' });
  await waitTurn(session.id, matched.turnId);
  assert.doesNotMatch(systemFor('执行发布前检查'), new RegExp(bodyMarker, 'u'));
  assert.match(systemFor('执行发布前检查'), /发布前检查/u);

  const updated = await api('/extensions/skills/' + created.id, 'PATCH', { always: true });
  assert.equal(updated.always, true);
  const resident = await api('/sessions/' + session.id + '/messages', 'POST', { content: '常驻后的普通问候' });
  await waitTurn(session.id, resident.turnId);
  assert.match(systemFor('常驻后的普通问候'), new RegExp(bodyMarker, 'u'));
});

test('短标识稳定可逆，预算外目录可按名称或简介翻页，禁用、异场景和越界技能不进入检索结果', async () => {
  const skills = Array.from({ length: 12 }, (_, index) => skill({
    id: 'plugin-' + 'x'.repeat(130) + index, name: '技能' + index, description: '目录关键词', contentMd: '正文' + index,
  }));
  const original = skillHandles(skills);
  assert.deepEqual(original, skillHandles([...skills].reverse()));
  const collision = original.get(skills[0].id);
  skills.push(skill({ id: collision, enabled: false, name: '目录关键词' }),
    skill({ id: 'other', scene: 'office', name: '目录关键词' }),
    skill({ id: 'project', source: 'project', name: '目录关键词', installPath: '/outside/SKILL.md' }));
  const handles = skillHandles(skills);
  assert.notEqual(handles.get(skills[0].id), collision);
  const input = { skills, projectRoot: null, scene: 'coding', enabledPluginIds: new Set(), userText: '', catalogBudgetChars: 55 };
  const prompt = resolveSkillPrompt(input);
  assert.ok(prompt.catalogIds.length > 0 && prompt.catalogIds.length < 12);
  assert.ok(prompt.catalogPrompt.includes(handles.get(prompt.catalogIds[0])));
  assert.doesNotMatch(prompt.catalogPrompt, /plugin-xxx/u);
  assert.match(prompt.catalogPrompt, /query/u);
  const loaded = [];
  const spec = createLoadSkillToolSpec({ store: { extensions: () => ({ plugins: [], skills }) },
    scene: input.scene, projectRoot: null, loadedFingerprints: new Map(), loadedSkills: [], onSkillLoaded: n => loaded.push(n) });
  const first = await spec.run({ query: '目录关键词' });
  const last = await spec.run({ query: '目录关键词', offset: first.nextOffset });
  assert.equal(first.nextOffset, 8);
  assert.equal(last.nextOffset, undefined);
  assert.equal(new Set([...first.candidates, ...last.candidates].map(item => item.id)).size, 12);
  assert.equal(loaded.length, 0);
  const target = skills.find(s => handles.get(s.id) === last.candidates[0].id);
  assert.ok(!prompt.catalogIds.includes(target.id));
  const body = await spec.run({ skill: last.candidates[0].id });
  assert.equal(body.content, target.contentMd);
  assert.equal(loaded[0].id, target.id);
  assert.equal((await spec.run({ skill: target.id })).alreadyLoaded, true);
});

test('大技能按当前上下文分段，共享并发预算，读完才发布一次事件；参考文件续读不破坏 UTF-8', async t => {
  const dir = tempDir(t, 'creaone-skill-pages-');
  const text = '中'.repeat(31999) + '🦊' + '长文'.repeat(34000);
  const example = skill({ id: 'big', contentMd: text, installPath: join(dir, 'SKILL.md') });
  const reference = 'abc' + '中文内容🦊'.repeat(5000);
  writeFileSync(join(dir, 'ref.md'), reference);
  const budget = new SkillOutputBudget();
  const notices = [];
  const spec = createLoadSkillToolSpec({ store: { extensions: () => ({ plugins: [], skills: [example] }) },
    projectRoot: null, loadedFingerprints: new Map(), loadedSkills: [], budget, onSkillLoaded: n => notices.push(n) });
  budget.reset(400);
  assert.equal((await spec.run({ skill: 'big' })).reason, 'budget');
  budget.reset(1500);
  const [small, blocked] = await Promise.all([spec.run({ skill: 'big' }), spec.run({ skill: 'big' })]);
  assert.ok(small.truncated && small.content.length < 1500);
  assert.equal(blocked.ok, false);
  assert.equal(notices.length, 0);
  budget.reset(100000);
  assert.equal((await spec.run({ skill: 'big', offset: small.nextOffset + 1 })).reason, 'invalid');
  example.contentMd += '新版';
  assert.equal((await spec.run({ skill: 'big', offset: small.nextOffset })).reason, 'invalid');
  assert.equal(notices.length, 0);
  example.contentMd = text;
  let body = '';
  for (let count = 0; count < 6; count++) {
    budget.reset(100000);
    const page = await spec.run({ skill: 'big', offset: body.length });
    assert.ok(page.content.length <= 32000);
    assert.doesNotMatch(page.content, /[\uD800-\uDFFF]/u);
    body += page.content;
    if (!page.truncated) break;
    assert.equal(page.nextOffset, body.length);
    assert.equal(notices.length, 0);
  }
  assert.equal(body, text);
  assert.equal(notices.length, 1);
  let ref = '';
  for (let count = 0; count < 5; count++) {
    budget.reset(100000);
    const page = await spec.run({ skill: 'big', referencePath: 'ref.md', offset: Buffer.byteLength(ref) });
    assert.ok(Buffer.byteLength(page.content) <= 32768);
    ref += page.content;
    if (!page.truncated) break;
    assert.equal(page.nextOffset, Buffer.byteLength(ref));
  }
  assert.equal(ref, reference);
  assert.equal(notices.length, 1);
});

test('手动与原生技能模式保留显式正文和参考目录，不指引调用未挂载工具', () => {
  const item = skill({ pluginId: 'sample', installPath: '/demo/SKILL.md' });
  for (const loadingMode of ['native_only', 'manual_only', 'deferred']) {
    const prompt = resolveSkillPrompt({
      skills: [item, skill({ id: 'other' })], scene: 'coding', userText: '', projectRoot: null,
      enabledPluginIds: new Set(['sample']), explicitSkillIds: [item.id], loadingMode,
    });
    assert.match(prompt.prompt, /只读参考目录/u);
    assert.match(prompt.prompt, /技能正文/u);
    assert.doesNotMatch(prompt.prompt, /load_skill|referencePath/u);
  }
});

test('内置模型通过目录短标识按需加载，重复调用复用正文，读取参考文件不再发事件', { timeout: 30000 }, async t => {
  const results = [];
  let handle;
  const fake = await startFakeModel({ respond({ write, body, task, toolCount }) {
    if (task !== '重构网页按钮的外观') return false;
    const system = body.messages.find(msg => msg.role === 'system').content;
    handle ??= /- \[([^\]]+)\] UI 设计与精修/u.exec(system)?.[1];
    results.push(body.messages.filter(m => m.role === 'tool').at(-1)?.content);
    if (toolCount < 3) {
      write({ tool_calls: [{ index: 0, id: 'load-' + toolCount, type: 'function', function: {
        name: 'load_skill', arguments: JSON.stringify({ skill: handle,
          ...(toolCount === 2 ? { referencePath: 'references/visual-verification.md' } : {}) }),
      } }] });
      write({}, 'tool_calls');
    } else write({ content: '完成' }, 'stop');
    return true;
  } });
  after(t, () => fake.close());
  const { api, waitTurn } = await startApi(t);
  await api('/models', 'POST', { name: '模拟', apiType: 'openai-compatible', baseUrl: fake.baseUrl,
    apiKey: 'magpie', models: ['group/test'], isDefault: true });
  const session = await api('/sessions', 'POST', { workspaceId: 'personal', scene: 'coding' });
  const base = '/sessions/' + session.id;
  const turn = await api(base + '/messages', 'POST', { content: '重构网页按钮的外观' });
  await waitTurn(session.id, turn.turnId);
  assert.match(handle, /^s-[a-f0-9]{12}$/u);
  assert.match(JSON.parse(results[1]).content, /不得改变业务逻辑/u);
  assert.equal(JSON.parse(results[2]).alreadyLoaded, true);
  assert.equal(JSON.parse(results[3]).referencePath, 'references/visual-verification.md');
  const notices = (await api(base + '/events')).filter(e => e.type === 'skills_loaded');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].payload.skills[0].status, 'invoked');
});

test('外部会话仅在 MCP 真正挂载后引导加载，显式重选送达，常驻复用如实记录', { timeout: 40000 }, async t => {
  const seen = [];
  const fake = (id, kind) => ({
    id, kind, name: id, capabilities: { canBeMaster: true, canInjectMcp: false, supportsResume: true, supportsApprovals: true },
    async probe() {
      return { id, name: id, defaultModel: 'fake', capabilities: this.capabilities,
        models: [{ id: 'fake', label: 'Fake', contextWindow: 128000 }] };
    },
    async run(request, callbacks) {
      const fallback = request.input.content === '续接失败';
      const servers = (request.input.content === '握手确认可用' || fallback) && request.enableMcp?.();
      if (fallback) callbacks.resumeFallback();
      seen.push(turnPrompt(request));
      callbacks.bind(id + (fallback ? '-new' : '-resume'));
      callbacks.delivered();
      if (servers) {
        const server = servers['creaone-orchestrator'];
        let seq = 0;
        const load = async args => {
          const response = await fetch(server.url, {
            method: 'POST', signal: AbortSignal.timeout(5000),
            headers: { ...server.headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
            body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method: 'tools/call',
              params: { name: 'load_skill', arguments: args } }),
          });
          assert.equal(response.status, 200);
          const { result } = await response.json();
          return result.structuredContent.result;
        };
        const matches = await load({ query: 'UI 设计' });
        const handle = matches.candidates.find(item => item.name.includes('UI 设计与精修')).id;
        const first = await load({ skill: handle });
        if (fallback) assert.equal(first.alreadyLoaded, true);
        else assert.match(first.content, /不得改变业务逻辑/u);
        assert.equal((await load({ skill: handle })).alreadyLoaded, true);
      }
      callbacks.emit('text_delta', { delta: '完成' });
    },
  });
  const adapters = [fake('opencode', 'acp'), fake('pi', 'cli')];
  const { api, waitTurn } = await startApi(t, { externalHarnesses: adapters });
  const ui = (await api('/extensions')).skills.find(item => item.pluginId === UI_DESIGN_PLUGIN_ID);
  for (const adapter of adapters) {
    await api('/harnesses/' + adapter.id + '/config', 'PATCH', { executablePath: process.execPath, defaultModel: 'fake' });
    const session = await api('/sessions', 'POST', { workspaceId: 'personal', scene: 'coding' });
    const base = '/sessions/' + session.id;
    const run = async (content, skillIds = []) => {
      const turn = await api(base + '/messages', 'POST', { harnessId: adapter.id, content, skillIds });
      await waitTurn(session.id, turn.turnId);
      const events = (await api(base + '/events')).filter(e => e.type === 'skills_loaded' && e.payload.turnId === turn.turnId);
      const notices = events.flatMap(event => event.payload.skills.filter(item => item.id === ui.id));
      assert.equal(notices.length, 1);
      return notices[0].status;
    };
    assert.equal(await run('无 MCP', [ui.id]), 'delivered');
    assert.doesNotMatch(seen.at(-1), /load_skill/u);
    if (adapter.id !== 'opencode') continue;
    assert.equal(await run('握手确认可用'), 'invoked');
    assert.match(seen.at(-1), /load_skill/u);
    assert.equal(await run('重新选择', [ui.id]), 'delivered');
    assert.match(seen.at(-1), /不得改变业务逻辑/u);
    assert.doesNotMatch(seen.at(-1), /load_skill/u);
    await api('/extensions/skills/' + ui.id, 'PATCH', { always: true });
    assert.equal(await run('继续使用常驻技能'), 'reused');
    assert.doesNotMatch(seen.at(-1), /不得改变业务逻辑/u);
    assert.equal(await run('续接失败'), 'delivered');
    assert.match(seen.at(-1), /不得改变业务逻辑/u);
    await api('/extensions/skills/' + ui.id, 'PATCH', { always: false });
  }
});
