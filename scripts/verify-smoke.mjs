import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import JSZip from 'jszip';
import { createKeychain } from '../electron/keychain.ts';
import { estimateTokens } from '../common/token-estimate.ts';
import { startRuntime } from '../src/runtime/server.ts';
import { fileConflictConfirmation } from '../src/storage/file-conflict-preview.ts';
import { memoryBrowser, screenshot } from '../test/fixtures/browser-bridge.mjs';
import { fakeMagpieModels, fakeSummary, startFakeModel, writeToolCalls } from '../test/fixtures/fake-model.mjs';

const longChainTask = '验证自定义场景与长链路';

export async function* stream(response) {
  assert.equal(response.status, 200);
  let buffer = '';
  for await (const text of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += text;
    let end;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const type = frame.match(/^event: (.+)$/mu)?.[1];
      const data = frame.match(/^data: (.+)$/mu)?.[1];
      if (type && data) yield { type, data: JSON.parse(data) };
    }
  }
}

/** 快速模拟模型可能在消息 POST 返回前结束轮次，验证脚本必须先拿到 SSE 响应再发送。 */
export async function subscribeBeforeSend(openStream, send) {
  const response = await openStream();
  assert.equal(response.status, 200);
  const frames = stream(response);
  const sent = await send();
  return { sent, frames };
}

async function verifyScenesAndAgent({ api, raw, fake, workspace }) {
  const builtin = await api('/scenes');
  assert.equal(builtin.filter(scene => scene.isBuiltin).length, 4);
  const protectedScene = await raw('/scenes/coding', 'DELETE');
  assert.equal(protectedScene.status, 403);
  assert.equal((await protectedScene.json()).code, 40301);
  const scene = await api('/scenes', 'POST', { id: 'smoke-check', label: '场景冒烟', instruction: '旧指令' });
  const updated = await api('/scenes/' + scene.id, 'PATCH', { instruction: '自定义场景冒烟指令', defaultRightTab: 'review' });
  assert.deepEqual((await api('/scenes')).find(item => item.id === scene.id), updated);
  const config = '/app/agent/config';
  assert.deepEqual(await api(config), {
    defaultPermissionMode: 'standard', defaultHarnessId: '', backgroundSummaryEnabled: false,
    fastshAccelerationEnabled: true, taskStateRecoveryEnabled: false,
  });
  const invalid = await raw(config, 'PATCH', { maxModelSteps: 8 });
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).code, 40001);

  const session = await api('/sessions', 'POST', { workspaceId: workspace.id, scene: scene.id });
  assert.equal(session.scene, scene.id);
  const route = '/sessions/' + session.id;
  const response = await raw(route + '/stream');
  const start = fake.contexts.length;
  const { turnId } = await api(route + '/messages', 'POST', { content: longChainTask });
  let text = '';
  let completed;
  for await (const { type, data } of stream(response)) {
    if (data.turnId !== turnId) continue;
    if (type === 'turn_error') assert.fail(JSON.stringify(data));
    if (type === 'text_delta') text += data.delta;
    if (type === 'turn_completed') {
      completed = data;
      break;
    }
  }
  assert.equal(completed?.finishReason, 'stop');
  assert.equal(completed.stepLimitReached, undefined);
  assert.equal(completed.stats.steps, 9);
  assert.equal(text, '已核对文件。\n\n## 阶段汇总');
  const calls = fake.contexts.slice(start).filter(body => body.stream);
  assert.equal(calls.length, 9);
  assert.ok(calls[0].messages.some(message => message.role === 'system' && message.content.includes(updated.instruction)));
  assert.ok(calls.at(-1).tools.length > 0);
  const history = await api(route + '/events');
  assert.deepEqual(history.find(event => event.type === 'assistant_message').payload, { turnId, content: text });
  assert.deepEqual(await api('/scenes/' + scene.id, 'DELETE'), { deleted: true });
}

async function verifyBrowserAndUpdate({ api, raw, id, browser }) {
  const route = '/sessions/' + id + '/browser';
  const url = 'https://example.test/';
  await api(route + '/open', 'POST', { url, mode: 'work' });
  browser.storage(id).set('smoke', 'work');
  const observed = await api(route + '/observe', 'POST', {});
  assert.equal(observed.screenshotDataUrl, screenshot);
  assert.ok(observed.lastObservationId);
  const action = { observationId: observed.lastObservationId, action: 'click', targetId: observed.elements[0].targetId };
  await api(route + '/act', 'POST', action);
  const stale = await raw(route + '/act', 'POST', action);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, 40902);
  await api(route + '/open', 'POST', { url, mode: 'ephemeral' });
  assert.equal(browser.storage(id).has('smoke'), false);
  assert.deepEqual(await api('/browser/work/clear', 'POST', {}), { cleared: true });
  assert.equal(browser.work.size, 0);
  const history = await api('/sessions/' + id + '/events');
  assert.ok(history.some(event => event.type === 'browser_state_updated'));
  assert.ok(!JSON.stringify(history).includes(screenshot));

  const insecureFeedUrl = 'http://127.0.0.1:1/latest.json';
  const insecure = await raw('/app/update/check', 'POST', { feedUrl: insecureFeedUrl });
  assert.equal(insecure.status, 400);
  assert.equal((await insecure.json()).code, 40001);
  const feedUrl = 'https://updates.example.test/latest.json';
  await api('/app/update/config', 'PATCH', { feedUrl, autoCheckOnStartup: false });
  assert.deepEqual(await api('/app/update/config'), { feedUrl, autoCheckOnStartup: false });
  const result = await api('/app/update/check', 'POST', { feedUrl });
  assert.equal(result.hasUpdate, true);
  assert.equal(result.latestVersion, '9.0.0');
  const desktop = '/app/desktop/config';
  assert.deepEqual(await api(desktop), { globalShortcut: 'Alt+Space' });
  assert.deepEqual(await api(desktop, 'PATCH', { globalShortcut: 'Ctrl+Shift+Space' }), { globalShortcut: 'Ctrl+Shift+Space' });
  const invalidShortcut = await raw(desktop, 'PATCH', { globalShortcut: 'alt+space&&&' });
  assert.equal(invalidShortcut.status, 400);
  assert.equal((await invalidShortcut.json()).code, 40001);
  assert.deepEqual(await api(desktop), { globalShortcut: 'Ctrl+Shift+Space' });
}

async function verifyOfficePlugins({ api, endpoint, token, timeout }) {
  const { id } = await api('/sessions', 'POST', { workspaceId: 'personal', scene: 'office', title: '办公预览冒烟' });
  const route = '/sessions/' + id;
  const response = await fetch(endpoint + route + '/stream', { headers: { Authorization: 'Bearer ' + token }, signal: timeout });
  const { turnId } = await api(route + '/messages', 'POST', { content: '发布办公预览' });
  const previews = new Map();
  for await (const { type, data } of stream(response)) {
    if (data.turnId !== turnId) continue;
    if (type === 'turn_error') assert.fail(JSON.stringify(data));
    if (type === 'artifact_preview') previews.set(data.kind, data);
    if (type === 'turn_completed') {
      assert.equal(data.finishReason, 'stop');
      break;
    }
  }
  assert.equal(previews.size, 2);
  assert.deepEqual(previews.get('table').payload.chart, { type: 'bar', labelKey: '类别', valueKey: '金额' });
  assert.equal(previews.get('review').payload.items[0].level, '测试');
  const history = await api(route + '/events');
  assert.deepEqual(history.filter(event => event.type === 'artifact_preview').map(event => event.payload), [...previews.values()]);
  const checklistId = previews.get('review').eventId;
  assert.equal(history.find(event => event.id === checklistId)?.payload.kind, 'review');
  const edit = { op: 'set', checklistId, itemId: 'test', done: true };
  await api(route + '/reviews', 'PATCH', edit);
  const updated = await api(route + '/reviews', 'PATCH', { op: 'add', checklistId, level: '边界', text: '核对发票日期' });
  assert.equal(updated.items[0].done, true);
  assert.deepEqual((await api(route + '/events')).find(event => event.id === checklistId).payload.payload, updated);
  for (const [kind, format] of [['table', 'excel'], ['review', 'word']]) {
    const { filePath, bytes } = await api(route + '/export/' + format, 'POST', previews.get(kind).payload);
    const output = readFileSync(filePath);
    assert.equal(output.length, bytes);
    assert.equal(output.subarray(0, 2).toString(), 'PK');
  }

  const archive = new JSZip().file('plugin.json', JSON.stringify({
    id: 'office-smoke', name: '办公验证插件', version: '1',
    skills: [{ name: '验证办公扩展', scene: 'office', contentMd: '验证热加载。' }],
  }));
  const { plugin, skillsAdded } = await api('/extensions/plugins/install', 'POST', {
    fileName: 'office-smoke.zip', base64Data: await archive.generateAsync({ type: 'base64' }),
  });
  assert.equal(plugin.source, 'local');
  assert.equal(skillsAdded, 1);
  const reloaded = await api('/extensions/plugins/reload', 'POST');
  assert.ok(reloaded.skills.some(skill => skill.pluginId === plugin.id));
  assert.equal((await api('/extensions/plugins/' + plugin.id, 'DELETE')).deleted, true);

  const bundle = { teamName: '本地冒烟团队', plugins: [{ id: 'team-smoke', name: '团队扩展', version: '1' }] };
  const synced = await api('/extensions/team-bundle/sync', 'POST', { bundleJson: JSON.stringify(bundle) });
  assert.equal(synced.pluginsMerged, 1);
  assert.deepEqual(await api('/extensions/team-bundle'), {
    subscriptionUrl: '', teamName: bundle.teamName, lastSyncedAt: synced.syncedAt,
  });
}

async function verifyExtensions({ api, raw, fake, temp, workspace, endpoint, token, timeout }) {
  const skillsRoot = join(temp, 'skills');
  const skillDir = join(skillsRoot, 'nested', 'review');
  const brokenDir = join(skillsRoot, 'broken');
  mkdirSync(skillDir, { recursive: true });
  mkdirSync(brokenDir);
  const file = join(skillDir, 'SKILL.md');
  const writeSkill = (description, text) => writeFileSync(file,
    `---\nname: "联调审核"\ndescription: >\n  ${description}\n  复核结果\n---\n${text}`);
  writeSkill('初次描述', '发现技能标记');
  writeFileSync(join(brokenDir, 'SKILL.md'), '---\nname: [\n---\n跳过内容');
  process.env.CREAONE_SKILL_DIRS = [join(temp, 'missing'), skillsRoot].join(';');
  const scan = await api('/extensions/skills/scan', 'POST', { workspaceId: workspace.id });
  assert.deepEqual([scan.added, scan.updated, scan.skills.length], [1, 0, 1]);
  const [skill] = scan.skills;
  assert.equal(skill.enabled, false);
  assert.equal(skill.scene, 'review');
  assert.equal(skill.source, 'discovered');
  assert.equal(skill.installPath, file);
  assert.equal(skill.description, '初次描述 复核结果');

  const session = await api('/sessions', 'POST', { workspaceId: 'personal', title: '扩展验证' });
  async function runTurn(content, options = {}, onApproval) {
    const { sent: { turnId }, frames } = await subscribeBeforeSend(
      () => fetch(`${endpoint}/sessions/${session.id}/stream`, {
        headers: { Authorization: `Bearer ${token}` }, signal: timeout,
      }),
      () => api(`/sessions/${session.id}/messages`, 'POST', { content, ...options }),
    );
    const events = [];
    for await (const frame of frames) {
      const { type, data } = frame;
      if (data.turnId !== turnId) continue;
      events.push(frame);
      if (type === 'turn_error') assert.fail(data.message);
      if (type === 'approval_required') {
        assert.equal(typeof onApproval, 'function');
        await onApproval(data);
      }
      if (type === 'turn_completed') {
        assert.equal(data.finishReason, 'stop');
        return events;
      }
    }
    assert.fail('轮次完成事件缺失');
  }
  const firstSkillTurn = await runTurn('鉴别技能：未启用', { skillIds: [skill.id] });
  assert.equal(firstSkillTurn.findLast(event => event.type === 'turn_metrics').data.stats.cacheHitRate, 75);
  assert.ok(!JSON.stringify(fake.contexts.at(-1).messages).includes('发现技能标记'));
  writeSkill('更新描述', '发现技能标记（更新）');
  const rescan = await api('/extensions/skills/scan', 'POST', {});
  assert.deepEqual([rescan.added, rescan.updated], [0, 1]);
  const enabled = await api(`/extensions/skills/${skill.id}`, 'PATCH', { enabled: true, scene: 'office' });
  assert.deepEqual([enabled.enabled, enabled.always, enabled.scene], [true, false, 'office']);
  // 按需加载：普通任务只注入目录简介，不注入技能正文。
  await runTurn('鉴别技能：按需启用');
  const onDemandPrompt = JSON.stringify(fake.contexts.at(-1).messages);
  assert.ok(!onDemandPrompt.includes('发现技能标记（更新）'));
  assert.ok(onDemandPrompt.includes('更新描述'));
  // 显式常驻后才每轮注入正文；重新扫描不得重置用户设置。
  const resident = await api(`/extensions/skills/${skill.id}`, 'PATCH', { always: true });
  assert.equal(resident.always, true);
  const again = await api('/extensions/skills/scan', 'POST', {});
  assert.deepEqual(again.skills.map(item => [item.id, item.enabled, item.scene, item.always]), [[skill.id, true, 'office', true]]);
  await runTurn('鉴别技能：已启用');
  assert.ok(JSON.stringify(fake.contexts.at(-1).messages).includes('发现技能标记（更新）'));

  const model = (await api('/models')).find(provider => provider.isDefault);
  const discover = await api('/models/discover', 'POST', { providerId: model.id });
  assert.deepEqual(discover.models, [{ id: 'primary', displayName: '主模型', ownedBy: 'local', contextWindow: 96000,
    maxInputTokens: 96000, routingKind: 'model', metadata: { maxInputTokens: 96000 } },
  { id: 'utility', displayName: 'utility', routingKind: 'model', metadata: {} }]);
  assert.deepEqual(await api('/models/discover', 'POST', { apiType: 'openai', baseUrl: fake.baseUrl, apiKey: 'smoke-secret' }), discover);
  const anthropic = await api('/models/discover', 'POST', { apiType: 'anthropic', baseUrl: fake.baseUrl.replace('/v1', '/anthropic'),
    apiKey: 'anthropic-secret' });
  assert.deepEqual(anthropic.models.map(item => item.id), ['claude-one', 'claude-two']);
  const unsupported = await raw('/models/discover', 'POST', { apiType: 'openai', baseUrl: fake.baseUrl + '/unsupported' });
  assert.equal(unsupported.status, 400);
  assert.match((await unsupported.json()).message, /不支持自动列举/u);
  process.env.CREAONE_MAGPIE_URL = fake.baseUrl.slice(0, -3) + '/offline';
  const offline = await api('/magpie/status');
  assert.equal(offline.online, false);
  assert.deepEqual(offline.models, []);

  process.env.CREAONE_MAGPIE_URL = fake.baseUrl.slice(0, -3);
  const status = await api('/magpie/status');
  assert.equal(status.online, true);
  assert.equal(status.baseUrl, fake.baseUrl);
  assert.equal(status.dashboardUrl, process.env.CREAONE_MAGPIE_URL);
  assert.deepEqual(status.models.map(item => item.id), fakeMagpieModels.map(item => item.id));
  assert.deepEqual(status.models.filter(item => item.isRoutingGroup).map(item => item.id), ['group/test', 'auto/test', 'custom-routing']);
  assert.equal(status.models[0].ownedBy, 'magpie');
  assert.deepEqual(status.models.slice(0, 2).map(item => item.contextWindow), [524288, 256000]);
  const provider = await api('/magpie/sync', 'POST', { models: ['group/test'], isDefault: true });
  assert.equal(provider.id, 'magpie-router');
  assert.equal(provider.hasApiKey, false);
  assert.equal((await api('/models')).length, 3);
  const updated = await api('/magpie/sync', 'POST', { models: ['group/test', 'auto/test'], isUtility: true, baseUrl: status.baseUrl });
  assert.equal(updated.id, provider.id);
  assert.equal(updated.isDefault, true);
  assert.equal(updated.isUtility, true);

  const record = join(temp, 'mcp-calls.txt');
  const mcpSecret = 'test-mcp-secret';
  const serverConfig = {
    name: '模拟 MCP', transport: 'stdio', command: process.execPath,
    args: [fileURLToPath(new URL('../test/fixtures/fake-mcp.mjs', import.meta.url)), record],
  };
  const invalidMcp = await raw('/mcp', 'POST', { name: '错误配置', transport: 'sse', url: 'file:///local' });
  assert.equal(invalidMcp.status, 400);
  assert.equal((await invalidMcp.json()).code, 40001);
  const mcp = await api('/mcp', 'POST', { ...serverConfig, enabled: false, env: { CREAONE_FAKE_MCP_SECRET: mcpSecret } });
  assert.equal(mcp.riskLevel, 'L3');
  assert.equal(mcp.status, 'idle');
  assert.equal(mcp.enabled, false);
  const tested = await api(`/mcp/${mcp.id}/test`, 'POST');
  assert.equal(tested.ok, true);
  assert.deepEqual(tested.tools.map(item => item.name), ['echo']);
  assert.ok(!JSON.stringify(await api('/mcp')).includes(mcpSecret));
  const db = new DatabaseSync(join(process.env.CREAONE_HOME, 'creaone.sqlite'), { readOnly: true });
  try {
    const config = db.prepare('SELECT config_json FROM mcp_servers WHERE id=?');
    assert.ok(!config.get(mcp.id).config_json.includes(mcpSecret));
    const credentialArgs = [
      ['--header', ['--header', 'Authorization: Bearer smoke-header-token'], 'smoke-header-token'],
      ['--header=', ['--header=Authorization: Bearer smoke-inline-header-token'], 'smoke-inline-header-token'],
      ['--auth', ['--auth', 'smoke-auth-token'], 'smoke-auth-token'],
      ['--bearer', ['--bearer', 'smoke-bearer-token'], 'smoke-bearer-token'],
      ['Authorization:', ['prefixAuthorization: Basic smoke-basic-token'], 'smoke-basic-token'],
      ['Bearer', ['prefixBearer smoke-standalone-token'], 'smoke-standalone-token'],
    ];
    for (const [label, args, secret] of credentialArgs) {
      const saved = await api('/mcp', 'POST', { ...serverConfig, enabled: false, args: [...serverConfig.args, ...args] });
      assert.ok(!config.get(saved.id).config_json.includes(secret), `${label} 不应出现在 config_json`);
      assert.ok(!JSON.stringify(await api('/mcp')).includes(secret), `${label} 不应出现在 GET /mcp`);
      assert.ok(!JSON.stringify(saved).includes(secret), `${label} 不应出现在 POST /mcp`);
      await api(`/mcp/${saved.id}`, 'DELETE');
    }
  } finally { db.close(); }
  const unavailable = await runTurn('调用模拟 MCP：停用中');
  assert.ok(unavailable.some(event => event.type === 'text_delta' && event.data.delta.includes('没有可用')));
  assert.equal((await api(`/mcp/${mcp.id}`, 'PATCH', { enabled: true })).enabled, true);
  const approval = async (data, decision) => {
    assert.equal(data.riskLevel, 'L3');
    assert.equal(data.toolName, `mcp__${mcp.id}__echo`);
    assert.equal(existsSync(record), false);
    const route = `/approvals/${data.approvalId}/resolve`;
    assert.equal((await raw(route, 'POST', { decision: 'allow_session' })).status, 400);
    await api(route, 'POST', { decision });
  };
  const rejected = await runTurn('调用模拟 MCP：拒绝', {}, data => approval(data, 'reject'));
  assert.equal(rejected.find(event => event.type === 'tool_result').data.ok, false);
  assert.equal(existsSync(record), false);
  const executed = await runTurn('调用模拟 MCP：批准', {}, data => approval(data, 'allow_once'));
  const output = executed.find(event => event.type === 'tool_result').data;
  assert.equal(output.ok, true);
  assert.match(output.output.content[0].text, /MCP 收到：调用模拟 MCP：批准/u);
  assert.ok(!JSON.stringify(output).includes(mcpSecret));
  assert.equal(readFileSync(record, 'utf8'), '调用模拟 MCP：批准\n');
  assert.equal(fake.contexts.at(-1).model, 'group/test');
  assert.equal(executed.findLast(event => event.type === 'turn_metrics').data.stats.contextWindow, 524288);
  assert.equal((await api('/mcp', 'POST', { ...serverConfig, id: mcp.id, riskLevel: 'L1' })).riskLevel, 'L1');
  const readOnly = await runTurn('调用模拟 MCP：免审批');
  assert.ok(readOnly.some(event => event.type === 'tool_result' && event.data.ok));
  assert.equal((await api(`/mcp/${mcp.id}`, 'DELETE')).deleted, true);
  assert.deepEqual(await api('/mcp'), []);
}

/** 使用真实 Runtime 与本机模拟模型校验 REST、流式事件和落盘结果。 */
export async function verifySmoke() {
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-smoke-')));
  const environment = new Map(['CREAONE_HOME', 'CREAONE_MAGPIE_URL', 'CREAONE_SKILL_DIRS'].map(key => [key, process.env[key]]));
  process.env.CREAONE_HOME = join(temp, 'data');
  const project = join(temp, 'project');
  let fake;
  let runtime;
  const subscription = new AbortController();
  const abortedSubscription = new AbortController();
  const timeout = AbortSignal.timeout(25_000);
  let stage = '启动运行时';
  try {
    mkdirSync(project);
    writeFileSync(join(project, 'demo.txt'), '初始内容\n');
    fake = await startFakeModel({
      respond({ body, task, toolCount, write }) {
        if (task === longChainTask) {
          if (toolCount === 0) write({ content: '已核对文件。' });
          if (toolCount < 8) writeToolCalls(write, ['read_file', { path: 'demo.txt' }]);
          else write({ content: '## 阶段汇总' }, 'stop');
          return true;
        }
        if (body.messages.some(message => message.role === 'user' && message.content === longChainTask)) {
          write({ content: '## 阶段汇总' }, 'stop');
          return true;
        }
      },
    });
    const browser = memoryBrowser();
    runtime = await startRuntime({
      host: { ...createKeychain(), browser },
      islandBridgePath: join(temp, 'island', 'external-agents.json'),
      updateFetch: async url => {
        if (url === 'https://updates.example.test/latest.json') {
          return {
            ok: true, status: 200, url,
            text: async () => JSON.stringify({ version: '9.0.0', notes: '冒烟更新' }),
          };
        }
        throw new Error('意外的更新清单地址: ' + url);
      },
    });
    const { baseUrl, token } = runtime.config;
    const endpoint = baseUrl.endsWith('/api/v1') ? baseUrl : baseUrl + '/api/v1';
    const raw = (path, method = 'GET', body) => fetch(endpoint + path, {
      signal: timeout, method,
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const api = async (path, method, body) => {
      const response = await raw(path, method, body);
      const result = await response.json();
      assert.equal(result.code, 0, JSON.stringify(result));
      return result.data;
    };
    assert.equal((await api('/health')).status, 'ok');
    assert.equal((await fetch(endpoint + '/workspaces', { signal: timeout })).status, 401);
    const preflight = await fetch(endpoint + '/workspaces', {
      method: 'OPTIONS', signal: timeout, headers: {
        Origin: 'http://localhost:5173', 'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'authorization, content-type',
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), 'http://localhost:5173');
    const workspace = await api('/workspaces', 'POST', { name: '联调项目', kind: 'coding', rootPath: project });
    const { id, stats: initialStats } = await api('/sessions', 'POST', { workspaceId: workspace.id });
    assert.equal(initialStats?.rounds, 0);
    assert.equal(initialStats.contextWindow, 128000);
    const modelConfig = { apiType: 'openai-compatible', baseUrl: fake.baseUrl, apiKey: 'smoke-secret' };
    const model = await api('/models', 'POST', { ...modelConfig, name: '模拟主模型', models: ['primary'], isDefault: true });
    const utilityProvider = await api('/models', 'POST', {
      ...modelConfig, name: '模拟辅助模型', models: ['utility'],
    });
    await api('/models/utility', 'PUT', { providerId: utilityProvider.id, modelId: 'utility' });
    await api('/models/discover', 'POST', { providerId: model.id });
    assert.equal((await fetch(endpoint + '/sessions/' + id + '/compact', { method: 'POST', signal: timeout })).status, 401);
    const insufficient = await raw('/sessions/' + id + '/compact', 'POST');
    assert.equal(insufficient.status, 400);
    assert.equal((await insufficient.json()).message, '当前暂无足够的可压缩历史对话');
    assert.equal(model.hasApiKey, true);
    assert.ok(!JSON.stringify(await api('/models')).includes('smoke-secret'));
    const database = new DatabaseSync(join(process.env.CREAONE_HOME, 'creaone.sqlite'), { readOnly: true });
    try {
      const { key_cipher } = database.prepare('SELECT key_cipher FROM model_providers WHERE id=?').get(model.id);
      assert.match(key_cipher, /^test:v1:/u);
      assert.notEqual(key_cipher, 'smoke-secret');
    } finally {
      database.close();
    }
    const checked = await api('/models/' + model.id + '/test', 'POST', {});
    assert.deepEqual(Object.values(checked.phases).map(phase => phase.verdict), ['passed', 'passed', 'passed']);
    assert.equal(checked.replyPreview, 'pong');
    const skill = await api('/extensions/skills', 'POST', { name: '验证', scene: 'coding', contentMd: '工作区技能标记' });
    const memory = await api('/memories', 'POST', { scope: 'project', workspaceId: workspace.id, title: '约定', content: '工作区记忆标记' });
    assert.equal((await api('/memories?workspaceId=' + workspace.id))[0].id, memory.id);
    const pinnedMemory = await api('/memories/' + memory.id, 'PATCH', { title: '常驻约定', pinned: true });
    assert.deepEqual(pinnedMemory, { ...memory, title: '常驻约定', pinned: true, updatedAt: pinnedMemory.updatedAt });
    assert.equal((await api('/memories?workspaceId=' + workspace.id))[0].title, '常驻约定');
    const { sent: { turnId, accepted }, frames: live } = await subscribeBeforeSend(
      () => fetch(endpoint + '/sessions/' + id + '/stream', {
        headers: { Authorization: 'Bearer ' + token },
        signal: AbortSignal.any([timeout, subscription.signal]),
      }),
      () => api('/sessions/' + id + '/messages', 'POST', { content: '请验证写入', skillIds: [skill.id] }),
    );
    assert.equal(accepted, true);
    stage = '处理 L2/L3 审批并等待会话标题';
    let completed = false;
    let snapshotId;
    let finishedTitle;
    let started = false;
    let stats;
    let liveMetrics = false;
    const risks = [];
    for await (const { type, data } of live) {
      if (type === 'turn_error') assert.fail(JSON.stringify(data));
      if (type === 'turn_started') started = data.turnId === turnId;
      if (type === 'approval_required') {
        assert.equal(data.turnId, turnId);
        const activity = (await api('/activity')).find(row => row.sessionId === id);
        assert.equal(activity.status, 'pending');
        assert.ok(activity.approvalIds.includes(data.approvalId));
        if (risks.length === 0) {
          const conflict = await raw('/sessions/' + id + '/compact', 'POST', {});
          assert.equal(conflict.status, 403);
          assert.deepEqual(await conflict.json(), { code: 40301, message: '请先停止当前回复再压缩会话', data: null });
        }
        risks.push(data.riskLevel);
        await api('/approvals/' + data.approvalId + '/resolve', 'POST', { decision: 'allow_once' });
      }
      if (type === 'snapshot_created') snapshotId = data.snapshot.id;
      if (type === 'turn_metrics') {
        liveMetrics ||= data.stats.rounds === 0 && data.stats.steps === 3 && data.stats.tokensPerSec > 0;
        stats = data.stats;
      }
      if (type === 'turn_completed') {
        completed = data.finishReason === 'stop';
        assert.deepEqual(data.stats, stats);
      }
      if (type === 'session_title_updated') finishedTitle = data.title;
      if (completed && finishedTitle) break;
    }
    assert.deepEqual(risks, ['L2', 'L3']);
    assert.equal(started, true);
    assert.ok(liveMetrics);
    assert.ok(stats.tokensPerSec > 0);
    assert.ok(stats.throughput?.model?.tokensPerSec > 0);
    assert.ok(stats.throughput?.turnAverage?.tokensPerSec > 0);
    assert.equal(stats.lastTurnTelemetry?.modelRequests, 3);
    assert.equal(stats.lastTurnTelemetry?.toolCalls, 2);
    assert.equal(stats.lastTurnTelemetry?.toolFailures, 0);
    assert.equal(stats.lastTurnTelemetry?.tokens.totalTokens, 3912);
    assert.equal(stats.lastTurnTelemetry?.tokens.lastContextTokens, 1304);
    assert.equal(stats.lastTurnTelemetry?.tokens.reasoningTokens, null);
    const {
      throughput: _throughput,
      lastTurnTelemetry: _lastTurnTelemetry,
      sessionCostSummary,
      turnCostSummary,
      ...accounting
    } = stats;
    for (const summary of [sessionCostSummary, turnCostSummary]) {
      assert.equal(summary?.status, 'unknown');
      assert.equal(summary?.unknownRequests, 3);
      assert.equal(summary?.partialRequests, 0);
      assert.deepEqual(summary?.byCurrency, {});
    }
    assert.deepEqual({ ...accounting, tokensPerSec: undefined }, {
      rounds: 1, steps: 3, inputTokens: 3840, outputTokens: 72, cachedInputTokens: 2880, totalTokens: 3912,
      lastContextTokens: 1304, contextWindow: 96000, contextInputLimit: 96000,
      contextWindowSource: 'discovered', tokensPerSec: undefined, cacheHitRate: 75,
      cacheReported: true,
      cache: {
        coverage: 'complete',
        totalInputTokens: 3840,
        reportedInputTokens: 3840,
        unreportedInputTokens: 0,
        cacheReadTokens: 2880,
        cacheCreationTokens: 0,
        uncachedInputTokens: 960,
        hitRate: 75,
        reportedRequests: 3,
        unreportedRequests: 0,
        source: 'provider',
      },
    });
    assert.deepEqual((await api('/sessions?workspaceId=' + workspace.id))[0].stats, stats);
    stage = '校验落盘、检索与快照回滚';
    assert.equal(finishedTitle, '请验证写入');
    assert.equal(readFileSync(join(project, 'demo.txt'), 'utf8'), '冒烟检索标记\n');
    const [snapshot] = await api('/sessions/' + id + '/snapshots');
    assert.equal(snapshot.id, snapshotId);
    assert.match(snapshot.diffText, /\+冒烟检索标记/u);
    assert.equal((await api('/sessions?q=' + encodeURIComponent('冒烟检索')))[0].id, id);
    assert.equal((await api('/sessions?q=' + encodeURIComponent('请验证写入')))[0].id, id);
    const events = await api('/sessions/' + id + '/events');
    // 首条消息受理后即前置生成标题（不等待轮次结束），校验标题更新与轮次完成事件均已持久化即可。
    assert.ok(events.some(event => event.type === 'session_title_updated' && event.payload.title === '请验证写入'));
    assert.ok(events.some(event => event.type === 'turn_completed'));
    assert.ok(events.some(event => event.type === 'assistant_message' && event.payload.content.includes('项目写入')));
    assert.ok(fake.contexts.some(body => JSON.stringify(body.messages).includes('工作区技能标记') &&
      JSON.stringify(body.messages).includes('工作区记忆标记')));
    const stoppedMemory = await api('/memories/' + memory.id, 'PATCH', { enabled: false });
    assert.equal(stoppedMemory.enabled, false);
    assert.equal(stoppedMemory.pinned, true);
    writeFileSync(join(project, 'demo.txt'), '外部写入\n');
    const conflict = await raw('/snapshots/' + snapshot.id + '/revert', 'POST', {});
    assert.equal(conflict.status, 409);
    const conflictResult = await conflict.json();
    assert.equal(conflictResult.code, 40901);
    const confirmation = fileConflictConfirmation(conflictResult.data.files);
    await api('/sessions/' + id + '/turns/' + turnId + '/revert', 'POST', { force: true, confirmation });
    assert.equal(readFileSync(join(project, 'demo.txt'), 'utf8'), '初始内容\n');
    assert.equal((await api('/snapshots/' + snapshot.id + '/revert', 'POST', {})).reverted, true);

    // 订阅同一会话的新轮次，验证仅思考或空输出的两次重试与显式停止。
    const secondResponse = await fetch(endpoint + '/sessions/' + id + '/stream', {
      headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.any([timeout, abortedSubscription.signal]),
    });
    const second = stream(secondResponse);
    stage = '验证会话压缩、事件推送与摘要落盘';
    const beforeCompact = await api('/sessions/' + id + '/events');
    const compacted = await api('/sessions/' + id + '/compact', 'POST');
    assert.equal(compacted.sessionId, id);
    assert.equal(compacted.summaryText, fakeSummary);
    assert.equal(compacted.compactedBeforeSeq, beforeCompact.at(-1).seq);
    assert.equal(compacted.compactedCount, 2);
    assert.deepEqual(Object.keys(compacted).sort(), [
      'compactedBeforeSeq', 'compactedCount', 'sessionId', 'stats', 'summaryText',
    ]);
    const {
      sessionCostSummary: compactedSessionCost,
      turnCostSummary: compactedTurnCost,
      ...compactedAccounting
    } = compacted.stats;
    const {
      sessionCostSummary: _statsSessionCost,
      turnCostSummary: _statsTurnCost,
      ...statsAccounting
    } = stats;
    assert.deepEqual(compactedAccounting, { ...statsAccounting, lastContextTokens: estimateTokens(fakeSummary) });
    for (const summary of [compactedSessionCost, compactedTurnCost]) {
      assert.equal(summary?.status, 'unknown');
      assert.ok(summary.unknownRequests > 0);
      assert.deepEqual(summary.byCurrency, {});
    }
    assert.equal(fake.contexts.at(-1).model, 'utility');
    assert.deepEqual((await api('/sessions?workspaceId=' + workspace.id))[0].stats, compacted.stats);
    const afterCompact = await api('/sessions/' + id + '/events');
    assert.deepEqual(afterCompact.slice(0, -1), beforeCompact);
    assert.equal(afterCompact.at(-1).type, 'session_compacted');
    const { compactedCount, ...compactionEvent } = compacted;
    const {
      sessionCostSummary: _persistedSessionCost,
      turnCostSummary: _persistedTurnCost,
      ...persistedCompactStats
    } = compactionEvent.stats;
    assert.deepEqual(afterCompact.at(-1).payload, { ...compactionEvent, stats: persistedCompactStats });
    for (;;) {
      const { value, done } = await second.next();
      if (done) assert.fail('事件流提前关闭');
      if (value.type !== 'session_compacted') continue;
      assert.deepEqual(value.data, compactionEvent);
      break;
    }
    assert.deepEqual((await second.next()).value, { type: 'turn_metrics', data: { sessionId: id, turnId, stats: compacted.stats } });
    stage = '等待空响应重试';
    const retry = await api('/sessions/' + id + '/messages', 'POST', { content: '测试空响应' });
    let retried = false;
    for (;;) {
      const { value, done } = await second.next();
      if (done) assert.fail('事件流提前关闭');
      const { type, data } = value;
      if (data.turnId !== retry.turnId) continue;
      if (type === 'turn_error') assert.fail(JSON.stringify(data));
      if (type === 'text_delta') retried ||= data.delta.includes('空响应重试成功');
      if (type === 'turn_completed') break;
    }
    assert.equal(retried, true);
    const modelMessages = JSON.stringify(fake.contexts.at(-1).messages);
    assert.ok(modelMessages.includes('[历史对话压缩摘要]'));
    assert.ok(modelMessages.includes('测试空响应'));
    assert.ok(!modelMessages.includes('请验证写入'));
    assert.ok(!modelMessages.includes('已验证项目写入与审批'));
    const compactedAgain = await api('/sessions/' + id + '/compact', 'POST', { providerId: model.id });
    assert.equal(compactedAgain.compactedCount, 2);
    assert.ok(compactedAgain.compactedBeforeSeq > compacted.compactedBeforeSeq);
    const summaryRequest = JSON.stringify(fake.contexts.at(-1).messages);
    assert.ok(summaryRequest.includes('已完成任务：验证项目写入'));
    assert.ok(!summaryRequest.includes('请验证写入'));
    stage = '等待轮次中止';
    const stopped = await api('/sessions/' + id + '/messages', 'POST', { content: '测试主动停止' });
    assert.equal((await api('/sessions/' + id + '/abort', 'POST')).aborted, true);
    for await (const { type, data } of second) {
      if (data.turnId !== stopped.turnId) continue;
      if (type === 'turn_error') assert.fail(JSON.stringify(data));
      if (type === 'turn_completed') {
        assert.equal(data.finishReason, 'aborted');
        stage = '验证办公预览、导出、插件热加载与团队配置';
        await verifyOfficePlugins({ api, endpoint, token, timeout });
        stage = '验证本机技能、模型发现、Magpie 和 MCP';
        await verifyExtensions({ api, raw, fake, temp, workspace, endpoint, token, timeout });
        stage = '验证工作浏览器隔离、一次性观察与更新清单';
        await verifyBrowserAndUpdate({ api, raw, id, browser });
        stage = '验证自定义场景、Agent 配置与触顶总结';
        await verifyScenesAndAgent({ api, raw, fake, workspace });
        return;
      }
    }
    assert.fail('缺少停止事件');
  } catch (error) {
    if (timeout.aborted) throw new Error('冒烟验证超时：' + stage, { cause: error });
    throw error;
  } finally {
    subscription.abort();
    abortedSubscription.abort();
    await runtime?.close();
    await fake?.close();
    for (const [key, value] of environment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(temp, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await verifySmoke();
  console.log('冒烟验证通过');
}
