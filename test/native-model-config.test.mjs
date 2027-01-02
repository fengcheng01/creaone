import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createKeychain } from '../electron/keychain.ts';
import {
  nativeConfigRevision, nativeConfiguredDefaultModel,
} from '../src/runtime/harnesses/native-config.ts';
import { startRuntime } from './runtime-test-support.mjs';
import { PERSONAL_WORKSPACE_ID } from '../src/shared/contract.ts';

const capabilities = {
  canBeMaster: true, canInjectMcp: false, supportsResume: true, supportsApprovals: true,
  supportsStreaming: true, supportsOfficeAndBrowser: false, supportsSteering: false,
};

function replaceFileAtomically(path, content) {
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, content);
  renameSync(temporary, path);
}

test('原生配置版本感知原子替换、Codex 模型清单，且不包含配置正文或密钥', t => {
  const directory = mkdtempSync(join(tmpdir(), 'creaone-native-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const claude = join(directory, 'claude');
  const codex = join(directory, 'codex');
  const configHome = join(directory, 'xdg');
  mkdirSync(claude);
  mkdirSync(codex);
  mkdirSync(configHome, { recursive: true });
  const env = { CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex, XDG_CONFIG_HOME: configHome };

  writeFileSync(join(claude, 'settings.json'), JSON.stringify({
    model: 'claude-a', env: { ANTHROPIC_AUTH_TOKEN: 'must-not-leak' },
  }));
  const claudeA = nativeConfigRevision('claude-code', env);
  assert.match(claudeA, /^[a-f0-9]{64}$/u);
  assert.equal(claudeA.includes('must-not-leak'), false);
  assert.equal(nativeConfiguredDefaultModel('claude-code', env), 'claude-a');
  replaceFileAtomically(join(claude, 'settings.json'), JSON.stringify({ model: 'claude-b' }));
  assert.notEqual(nativeConfigRevision('claude-code', env), claudeA);
  assert.equal(nativeConfiguredDefaultModel('claude-code', env), 'claude-b');

  const codexConfig = join(codex, 'config.toml');
  const catalog = join(codex, 'models.json');
  writeFileSync(codexConfig, 'model = "codex-a"\nmodel_catalog_json = "models.json"\n');
  writeFileSync(catalog, '["codex-a"]');
  const codexA = nativeConfigRevision('codex', env);
  assert.equal(nativeConfiguredDefaultModel('codex', env), 'codex-a');
  replaceFileAtomically(codexConfig, 'model = "codex-b"\nmodel_catalog_json = "models.json"\n');
  const codexB = nativeConfigRevision('codex', env);
  assert.notEqual(codexB, codexA);
  assert.equal(nativeConfiguredDefaultModel('codex', env), 'codex-b');
  replaceFileAtomically(catalog, '["codex-b","codex-c"]');
  assert.notEqual(nativeConfigRevision('codex', env), codexB);

  const openCode = join(configHome, 'opencode');
  mkdirSync(openCode, { recursive: true });
  writeFileSync(join(openCode, 'opencode.json'), '{"model":"provider/a"}');
  const openCodeA = nativeConfigRevision('opencode', env);
  replaceFileAtomically(join(openCode, 'opencode.json'), '{"model":"provider/b"}');
  assert.notEqual(nativeConfigRevision('opencode', env), openCodeA);
});

test('原生配置变化后普通列表自动重探，默认模式下一轮生效且运行中任务不被打断', {
  timeout: 30000,
}, async t => {
  const home = mkdtempSync(join(tmpdir(), 'creaone-native-refresh-'));
  const revisionFile = join(home, 'native-models.txt');
  writeFileSync(revisionFile, 'model-a');
  const currentNativeModel = () => readFileSync(revisionFile, 'utf8').trim();
  const nativeRevision = () => createHash('sha256').update(currentNativeModel()).digest('hex');
  let probes = 0;
  const seen = [];
  const firstGate = Promise.withResolvers();
  const codex = {
    id: 'codex', name: 'Codex', kind: 'builtin', capabilities,
    nativeConfigRevision: nativeRevision,
    async probe() {
      const nativeModel = currentNativeModel();
      probes++;
      return {
        id: 'codex', name: 'Codex', kind: 'builtin', available: true, authenticated: true,
        version: '1.0.0', executablePath: process.execPath, configuredPath: '',
        defaultModel: nativeModel, reason: null,
        models: [{ id: nativeModel, label: nativeModel, isDefault: true }],
        capabilities, checkedAt: new Date().toISOString(),
      };
    },
    async run(request, callbacks) {
      const effective = request.modelId || currentNativeModel();
      seen.push({ content: request.input.content, explicit: request.modelId ?? '', effective });
      callbacks.bind('thread');
      callbacks.delivered?.();
      if (request.input.content === '运行中不中断') await firstGate.promise;
      callbacks.emit('text_delta', { delta: '完成' });
    },
  };
  const runtime = await startRuntime({ host: createKeychain(), home, externalHarnesses: [codex] });
  t.after(async () => {
    firstGate.resolve();
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  });
  const { baseUrl, token } = runtime.config;
  const api = async (path, method = 'GET', body) => (await fetch(baseUrl + path, {
    method, headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
  })).json();
  const waitTerminal = async (sessionId, turnId) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const { data: events } = await api(`/sessions/${sessionId}/events`);
      const terminal = events.find(event => event.payload.turnId === turnId &&
        ['turn_completed', 'turn_error'].includes(event.type));
      if (terminal) return terminal;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail('轮次未结束');
  };

  await api('/harnesses/codex/config', 'PATCH', { executablePath: process.execPath });
  await api('/harnesses');
  const baselineProbes = probes;
  const { data: session } = await api('/sessions', 'POST', {
    workspaceId: PERSONAL_WORKSPACE_ID, harnessId: 'codex',
  });
  assert.equal(session.activeModelSource, 'default');

  const running = await api(`/sessions/${session.id}/messages`, 'POST', {
    harnessId: 'codex', content: '运行中不中断', modelSource: 'default',
  });
  for (let attempt = 0; seen.length < 1 && attempt < 100; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  replaceFileAtomically(revisionFile, 'model-b');

  await api('/harnesses');
  let switchedList;
  for (let attempt = 0; attempt < 100; attempt++) {
    switchedList = await api('/harnesses');
    if (probes > baselineProbes && switchedList.data.find(item => item.id === 'codex').defaultModel === 'model-b') break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(switchedList.data.find(item => item.id === 'codex').defaultModel, 'model-b');
  assert.ok(probes > baselineProbes, '普通列表应因原生配置版本变化而重新探测');
  assert.equal((await api('/harnesses')).data.find(item => item.id === 'codex').defaultModel, 'model-b');
  const probeCountAfterRefresh = probes;
  assert.equal((await api('/harnesses?refresh=1')).data.find(item => item.id === 'codex').defaultModel, 'model-b');
  assert.equal(probes, probeCountAfterRefresh, '新鲜缓存不应重复探测');
  assert.equal(seen[0].effective, 'model-a');
  firstGate.resolve();
  assert.equal((await waitTerminal(session.id, running.data.turnId)).type, 'turn_completed');

  const next = await api(`/sessions/${session.id}/messages`, 'POST', {
    harnessId: 'codex', content: '使用新配置', modelSource: 'default',
  });
  await waitTerminal(session.id, next.data.turnId);
  assert.deepEqual(seen[1], {
    content: '使用新配置', explicit: '', effective: 'model-b',
  });
  const afterDefault = (await api('/sessions')).data.find(item => item.id === session.id);
  assert.equal(afterDefault.activeModel, '');
  assert.equal(afterDefault.activeModelSource, 'default');

  await api(`/sessions/${session.id}/harness`, 'POST', {
    harnessId: 'codex', modelId: 'model-a', modelSource: 'native',
  });
  const fixed = await api(`/sessions/${session.id}/messages`, 'POST', {
    harnessId: 'codex', modelId: 'model-a', modelSource: 'native', content: '固定模型保持不变',
  });
  await waitTerminal(session.id, fixed.data.turnId);
  assert.deepEqual(seen[2], {
    content: '固定模型保持不变', explicit: 'model-a', effective: 'model-a',
  });
  const afterFixed = (await api('/sessions')).data.find(item => item.id === session.id);
  assert.equal(afterFixed.activeModel, 'model-a');
  assert.equal(afterFixed.activeModelSource, 'native');
});
