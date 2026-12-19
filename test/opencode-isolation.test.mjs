import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  parseOpenCodeConfig, prepareOpenCodeNotificationIsolation, sanitizeOpenCodeConfig,
} from '../src/runtime/harnesses/opencode-isolation.ts';

test('OpenCode JSONC 清理保留字符串中的 URL 与占位符，只移除插件入口', () => {
  const source = `{
    // 通知插件不能进入 CreaOne 托管进程
    "provider": { "local": { "url": "https://example.test/v1" } },
    "instruction": "{env:HOME}/AGENTS.md",
    "plugin": ["notify-os"],
  }`;
  assert.deepEqual(parseOpenCodeConfig(source)?.plugin, ['notify-os']);
  assert.deepEqual(sanitizeOpenCodeConfig(source), {
    provider: { local: { url: 'https://example.test/v1' } },
    instruction: '{env:HOME}/AGENTS.md',
  });
});

test('OpenCode 托管配置去掉全局插件但保留供应商配置，认证数据目录不变', async () => {
  const root = mkdtempSync(join(tmpdir(), 'creaone-opencode-isolation-test-'));
  try {
    const configHome = join(root, 'xdg');
    const configDirectory = join(configHome, 'opencode');
    mkdirSync(join(configDirectory, 'plugins'), { recursive: true });
    mkdirSync(join(configDirectory, 'agent'), { recursive: true });
    mkdirSync(join(configDirectory, 'node_modules', 'notify-os'), { recursive: true });
    writeFileSync(join(configDirectory, 'config.json'), JSON.stringify({
      plugin: ['file:///tmp/notify.js'],
      provider: { local: { options: { baseURL: 'https://example.test/v1' } } },
    }));
    writeFileSync(join(configDirectory, 'opencode.json'), `{
      // 用户模型仍应保留
      "model": "local/main",
      "plugin": ["notify-package"],
    }`);
    writeFileSync(join(configDirectory, 'plugins', 'notify.js'), 'export default async () => ({})\n');
    writeFileSync(join(configDirectory, 'node_modules', 'notify-os', 'index.js'), '');
    writeFileSync(join(configDirectory, 'agent', 'reviewer.md'), 'review\n');

    const project = join(root, 'project');
    mkdirSync(project);
    const baseEnv = { ...process.env, XDG_CONFIG_HOME: configHome };
    const runtime = prepareOpenCodeNotificationIsolation(baseEnv, project);
    assert.notEqual(runtime.env.XDG_CONFIG_HOME, configHome);
    assert.equal(runtime.env.OPENCODE_PURE, '1');
    assert.equal(runtime.env.XDG_DATA_HOME, baseEnv.XDG_DATA_HOME);

    const isolated = runtime.env.OPENCODE_CONFIG_DIR;
    assert.ok(isolated);
    const config = JSON.parse(readFileSync(join(isolated, 'config.json'), 'utf8'));
    const opencode = JSON.parse(readFileSync(join(isolated, 'opencode.json'), 'utf8'));
    assert.equal(config.plugin, undefined);
    assert.equal(opencode.plugin, undefined);
    assert.equal(config.provider.local.options.baseURL, 'https://example.test/v1');
    assert.equal(opencode.model, 'local/main');
    assert.equal(existsSync(join(isolated, 'plugins')), false);
    assert.equal(existsSync(join(isolated, 'node_modules')), false);
    assert.equal(readFileSync(join(isolated, 'agent', 'reviewer.md'), 'utf8'), 'review\n');
    assert.deepEqual(JSON.parse(readFileSync(join(configDirectory, 'config.json'), 'utf8')).plugin,
      ['file:///tmp/notify.js']);

    const isolatedRoot = runtime.env.XDG_CONFIG_HOME;
    await runtime.dispose();
    assert.equal(existsSync(isolatedRoot), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('项目含 OpenCode 插件时关闭项目执行配置，自定义配置文件也先清理再加载', async () => {
  const root = mkdtempSync(join(tmpdir(), 'creaone-opencode-project-test-'));
  try {
    const project = join(root, 'project');
    mkdirSync(join(project, '.opencode', 'plugin'), { recursive: true });
    writeFileSync(join(project, '.opencode', 'plugin', 'notify.js'), 'export default async () => ({})\n');
    const explicit = join(root, 'custom.jsonc');
    writeFileSync(explicit, `{
      "plugin": ["notify"],
      "provider": { "kept": { "api": "https://example.test" } },
    }`);
    const runtime = prepareOpenCodeNotificationIsolation({
      ...process.env,
      XDG_CONFIG_HOME: join(root, 'empty-config'),
      OPENCODE_CONFIG: explicit,
    }, project);
    assert.equal(runtime.env.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
    assert.notEqual(runtime.env.OPENCODE_CONFIG, explicit);
    const sanitized = JSON.parse(readFileSync(runtime.env.OPENCODE_CONFIG, 'utf8'));
    assert.equal(sanitized.plugin, undefined);
    assert.equal(sanitized.provider.kept.api, 'https://example.test');
    assert.equal(runtime.env.OPENCODE_PURE, '1');
    await runtime.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
