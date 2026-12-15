/**
 * Agent 引擎版本更新探测纯逻辑测试（compareVersions / coreVersion / checkHarnessUpdates）。
 * 覆盖「检测+提示，不自动安装」：仅核对最新版本并给出升级命令，跳过内置与自定义 ACP 引擎。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { compareVersions, coreVersion, checkHarnessUpdates } from '../src/runtime/harnesses/updates.ts';

test('coreVersion 提取数字核心版本，compareVersions 正确比较', () => {
  assert.equal(coreVersion('v1.19.6'), '1.19.6');
  assert.equal(coreVersion('19.6.0-beta.1'), '19.6.0');
  assert.equal(coreVersion('builtin'), null);
  assert.equal(coreVersion(null), null);
  assert.equal(compareVersions('1.2.10', '1.2.9'), 1);
  assert.equal(compareVersions('1.2.0', '1.2.0'), 0);
  assert.equal(compareVersions('1.2', '1.3'), -1);
  assert.equal(compareVersions('0.2.2-rc.6', '0.2.2-rc.5'), 1);
  assert.equal(compareVersions('0.2.2', '0.2.2-rc.5'), 1);
  assert.equal(compareVersions('0.2.2-rc.5', '0.2.2'), -1);
});

test('checkHarnessUpdates 联网核对最新版本并给出升级命令，跳过内置与自定义引擎', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes('opencode-ai')) return { ok: true, json: async () => ({ 'dist-tags': { latest: '0.5.0' } }) };
    if (target.includes('@openai')) return { ok: true, json: async () => ({ 'dist-tags': { latest: '1.0.0' } }) };
    if (target.includes('deepseek-ai')) return { ok: true, json: async () => ({ 'dist-tags': { latest: '0.2.2-rc.6' } }) };
    if (target.includes('mimo-ai')) return { ok: true, json: async () => ({ 'dist-tags': { latest: '0.3.0' } }) };
    if (target.includes('google')) return { ok: true, json: async () => ({ 'dist-tags': { latest: '0.9.0' } }) };
    throw new Error('network down');
  };
  try {
    const harnesses = [
      { id: 'creaone-native', name: '内置', version: 'builtin' },
      { id: 'opencode', name: 'OpenCode', version: '0.4.0' },
      { id: 'codex', name: 'Codex', version: '1.0.0' },
      { id: 'deepseek-harness', name: 'DeepSeek Harness', version: '0.2.2-rc.5' },
      { id: 'mimo-code', name: 'MiMo Code', version: '0.2.0' },
      { id: 'acp-mimo-local', name: 'MiMo 自定义', version: '0.2.0', presetId: 'mimo-code' },
      { id: 'acp-gemini-local', name: 'Gemini 自定义', version: '0.8.0', presetId: 'gemini-cli' },
      { id: 'antigravity', name: 'Antigravity', version: '2.0.0' },
      { id: 'acp-custom', name: '自定义', version: '1.0.0' },
    ];
    const result = await checkHarnessUpdates(harnesses, new AbortController().signal);
    const byId = Object.fromEntries(result.map(item => [item.id, item]));
    assert.equal(byId['creaone-native'], undefined, '内置引擎不参与更新检测');
    assert.equal(byId['acp-custom'], undefined, '未登记来源的自定义引擎不参与');
    assert.equal(byId.opencode.status, 'update-available');
    assert.equal(byId.opencode.hasUpdate, true);
    assert.equal(byId.opencode.latestVersion, '0.5.0');
    assert.equal(byId.opencode.upgradeCommand, 'npm install -g opencode-ai@latest');
    assert.equal(byId.codex.status, 'latest');
    assert.equal(byId.codex.hasUpdate, false);
    assert.equal(byId['deepseek-harness'].status, 'update-available');
    assert.equal(byId['deepseek-harness'].hasUpdate, true);
    assert.equal(byId['deepseek-harness'].packageName, '@deepseek-ai/dsh');
    assert.equal(byId['deepseek-harness'].latestVersion, '0.2.2-rc.6');
    assert.equal(byId['deepseek-harness'].upgradeCommand, 'npm install -g @deepseek-ai/dsh@latest');
    assert.equal(byId['mimo-code'].status, 'update-available');
    assert.equal(byId['mimo-code'].packageName, '@mimo-ai/cli');
    assert.equal(byId['mimo-code'].upgradeCommand, 'npm install -g @mimo-ai/cli@latest');
    assert.equal(byId['acp-mimo-local'].status, 'update-available');
    assert.equal(byId['acp-mimo-local'].packageName, '@mimo-ai/cli');
    assert.equal(byId['acp-gemini-local'].status, 'update-available');
    assert.equal(byId['acp-gemini-local'].upgradeCommand, 'npm install -g @google/gemini-cli@latest');
    assert.equal(byId.antigravity.status, 'manual');
  } finally {
    globalThis.fetch = original;
  }
});
