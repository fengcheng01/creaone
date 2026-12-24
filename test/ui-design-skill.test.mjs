import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createKeychain } from '../electron/keychain.ts';
import { resolveSkillPrompt, shouldAutoActivateUiDesign, UI_DESIGN_PLUGIN_ID } from '../src/runtime/skill-prompt.ts';
import { turnPrompt } from '../src/runtime/harnesses/types.ts';
import { startRuntime } from '../src/runtime/server.ts';
import { Store } from '../src/storage/db.ts';
import { PluginLoader } from '../src/tools/plugin-loader.ts';
import { startFakeModel } from './fixtures/fake-model.mjs';
import { stream } from '../scripts/verify-smoke.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pluginDir = join(repoRoot, 'assets', 'builtin', 'plugins', UI_DESIGN_PLUGIN_ID);
const host = { encrypt: value => Buffer.from(value).toString('base64'), decrypt: value => Buffer.from(value, 'base64').toString() };

function tempDir(t, prefix) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function skill(overrides = {}) {
  return {
    id: 'skill', pluginId: null, source: 'builtin', scene: 'coding', name: '技能',
    description: '', installPath: null, contentMd: '技能正文', enabled: true, ...overrides,
  };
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
  const root = tempDir(t, 'creaone-ui-skill-loader-');
  const home = join(root, 'data');
  mkdirSync(home);
  let store = new Store(home);
  t.after(() => store.close());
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
  assert.match(found[0].contentMd, /UI 设计与精修/u);

  loader.reload();
  loader.reload();
  const repeated = store.extensions();
  assert.equal(repeated.skills.filter(item => item.pluginId === UI_DESIGN_PLUGIN_ID).length, 1);
  assert.equal(repeated.skills.find(item => item.id === skillId).id, skillId);
  assert.equal(repeated.skills.find(item => item.id === local.id).contentMd, '不要覆盖我');

  store.setSkillEnabled(skillId, false);
  store.close();
  store = new Store(home);
  loader = new PluginLoader(store, host, home, repoRoot);
  const restarted = loader.reload();
  assert.equal(restarted.skills.find(item => item.id === skillId).enabled, false);
  assert.equal(restarted.skills.filter(item => item.pluginId === UI_DESIGN_PLUGIN_ID).length, 1);
});

test('UI Skill 仅在明确的界面任务中自动触发，不因前端或普通代码任务触发', () => {
  for (const text of [
    '帮我做一个设置页面，界面更精致', '把设置页美化一下', '重构这个 React 组件的布局和视觉样式',
    '优化这个弹窗的间距和视觉层次', '评审这个界面的可访问性', 'redesign the settings page', 'review this UI',
    '创建一个设置页面', '实现登录页面', 'build a dashboard',
    '新建仪表盘页面', '创建一个查询页面', 'create a query page', '请审查 UI 的配色',
    '不要改 UI，但需要创建设置页面', "don't change the UI, build a dashboard",
    '不要改 UI 但要创建页面', "don't touch the UI but build a dashboard",
    '创建一个登录页面并修复后端接口', "build a dashboard and fix the backend API",
  ]) assert.equal(shouldAutoActivateUiDesign(text), true, text);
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
  ]) assert.equal(shouldAutoActivateUiDesign(text), false, text);
});

test('统一解析器按显式优先、场景自动、去重与完整条目预算构建提示词', () => {
  const alpha = skill({ id: 'alpha', scene: 'review', name: 'Alpha', contentMd: 'ALPHA_RULE' });
  const beta = skill({ id: 'beta', scene: 'office', name: 'Beta', contentMd: 'BETA_RULE' });
  const sceneSkill = skill({ id: 'scene', scene: 'coding', name: 'Scene', contentMd: 'SCENE_RULE' });
  const ui = skill({ id: 'ui', pluginId: UI_DESIGN_PLUGIN_ID, scene: 'coding', name: 'UI', contentMd: 'UI_RULE' });
  const disabledUi = { ...ui, id: 'ui-off', enabled: false };
  const projectRoot = join(repoRoot, '.tmp-project');
  const inside = skill({ id: 'project-in', source: 'project', scene: 'coding', name: '项目内',
    installPath: join(projectRoot, '.creaone', 'skills', 'in', 'SKILL.md'), contentMd: 'PROJECT_IN' });
  const outside = skill({ id: 'project-out', source: 'project', scene: 'coding', name: '项目外',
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

  const auto = resolveSkillPrompt({
    skills: all, enabledPluginIds: enabled, scene: 'coding', projectRoot, userText: '修复后端 API 的登录接口',
  });
  assert.deepEqual(auto.includedIds, ['scene', 'project-in']);
  assert.doesNotMatch(auto.prompt, /UI_RULE|PROJECT_OUT/u);

  const uiAuto = resolveSkillPrompt({
    skills: all, enabledPluginIds: enabled, scene: 'office', projectRoot,
    userText: '重构这个设置页面的布局和视觉样式',
  });
  assert.deepEqual(uiAuto.includedIds, ['beta', 'ui']);
  assert.match(uiAuto.prompt, /UI_RULE/u);

  const uiExplicit = resolveSkillPrompt({
    skills: all, enabledPluginIds: enabled, scene: 'office', projectRoot,
    explicitSkillIds: ['ui'], userText: '普通后端任务',
  });
  assert.deepEqual(uiExplicit.includedIds, ['ui', 'beta']);
  assert.match(uiExplicit.prompt, /不能绕过审批/u);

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

  const first = skill({ id: 'first', name: 'First', contentMd: 'A'.repeat(80) });
  const second = skill({ id: 'second', name: 'Second', contentMd: 'B'.repeat(80) });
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
    explicitSkillIds: ['first'], userText: '', budgetChars: ('### First\n' + 'A'.repeat(80)).length,
  });
  assert.deepEqual(explicitWins.includedIds, ['first']);
  assert.deepEqual(explicitWins.omitted.map(item => item.id), ['second']);
});

async function startApi(t, options = {}) {
  const home = tempDir(t, 'creaone-ui-skill-runtime-');
  const runtime = await startRuntime({ host: createKeychain(), home, ...options });
  t.after(() => runtime.close());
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
    t.after(close);
    return { events, close };
  };
  return { runtime, api, raw, waitTurn, openStream };
}

const SKILL_MARKER = 'UI 设计与精修';
const RULE_MARKER = '不得改变业务逻辑';

test('内置 Agent 的真实模型请求按需注入 Skill，显式跨场景选择优先，关闭后不注入并给出反馈', { timeout: 40_000 }, async t => {
  const fake = await startFakeModel({ respond({ write }) {
    write({ content: '已完成' }, 'stop');
    return true;
  } });
  t.after(() => fake.close());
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

  const auto = await api('/sessions/' + session.id + '/messages', 'POST', {
    content: '重构这个设置页面的布局和视觉样式',
  });
  await waitTurn(session.id, auto.turnId);
  assert.match(systemFor('重构这个设置页面的布局和视觉样式'), new RegExp(SKILL_MARKER + '|' + RULE_MARKER, 'u'));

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
  t.after(async () => {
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
      captured.push({ id, prompt: turnPrompt(request), append: request.systemAppend ?? '', input: request.input.content });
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
  const auto = await api('/sessions/' + session.id + '/messages', 'POST', {
    harnessId: 'opencode', content: '优化这个弹窗的间距和视觉层次',
  });
  await waitTurn(session.id, auto.turnId);
  assert.match(captured.at(-1).prompt, new RegExp(RULE_MARKER, 'u'));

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
