import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { UI_DESIGN_PLUGIN_ID } from '../src/runtime/skill-prompt.ts';
import { Store } from '../src/storage/db.ts';
import { PluginLoader } from '../src/tools/plugin-loader.ts';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sourcePlugin = join(repoRoot, 'assets', 'builtin', 'plugins', UI_DESIGN_PLUGIN_ID);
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
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  after(t, () => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function packagedApp(t, withUnpacked) {
  const root = tempDir(t, 'creaone-packaged-plugins-');
  const home = join(root, 'data');
  const resources = join(root, 'resources');
  const archive = join(resources, 'app.asar');
  const unpacked = join(resources, 'app.asar.unpacked');
  const archivePlugin = join(archive, 'assets', 'builtin', 'plugins', UI_DESIGN_PLUGIN_ID);
  mkdirSync(home);
  mkdirSync(archivePlugin, { recursive: true });
  const manifest = JSON.parse(readFileSync(join(sourcePlugin, 'plugin.json'), 'utf8'));
  writeFileSync(join(archivePlugin, 'plugin.json'), JSON.stringify({ ...manifest, version: '9.9.9' }));
  writeFileSync(join(archivePlugin, 'SKILL.md'), '不应从 ASAR 虚拟路径读取');
  if (withUnpacked) {
    cpSync(sourcePlugin, join(unpacked, 'assets', 'builtin', 'plugins', UI_DESIGN_PLUGIN_ID), { recursive: true });
  }
  return { home, archive, unpacked };
}

test('正式打包环境从 app.asar.unpacked 加载内置 Skill，并保留禁用状态', t => {
  const { home, archive, unpacked } = packagedApp(t, true);
  let store = new Store(home);
  after(t, () => store.close());
  let loader = new PluginLoader(store, host, home, archive);
  const first = loader.reload();
  const plugin = first.plugins.find(item => item.id === UI_DESIGN_PLUGIN_ID);
  const skill = first.skills.find(item => item.pluginId === UI_DESIGN_PLUGIN_ID);
  const record = store.pluginRecords().find(item => item.id === UI_DESIGN_PLUGIN_ID);

  assert.ok(plugin);
  assert.ok(skill);
  assert.ok(record);
  assert.equal(plugin.status, 'ready');
  assert.equal(plugin.version, '1.0.0');
  assert.equal(record.installPath, join(unpacked, 'assets', 'builtin', 'plugins', UI_DESIGN_PLUGIN_ID));
  assert.match(skill.contentMd, /UI 设计与精修/u);

  store.setSkillEnabled(skill.id, false, undefined, true);
  store.close();
  store = new Store(home);
  loader = new PluginLoader(store, host, home, archive);
  const restarted = loader.reload();
  const retained = restarted.skills.find(item => item.id === skill.id);
  assert.equal(restarted.plugins.find(item => item.id === UI_DESIGN_PLUGIN_ID).status, 'ready');
  assert.equal(retained.enabled, false);
  assert.equal(retained.always, true);
});

test('正式打包环境缺少 app.asar.unpacked 时不会回退读取 ASAR 虚拟路径', t => {
  const { home, archive, unpacked } = packagedApp(t, true);
  const store = new Store(home);
  after(t, () => store.close());
  const loader = new PluginLoader(store, host, home, archive);
  assert.equal(loader.reload().plugins.find(item => item.id === UI_DESIGN_PLUGIN_ID).status, 'ready');

  rmSync(unpacked, { recursive: true, force: true });
  const reloaded = loader.reload().plugins.find(item => item.id === UI_DESIGN_PLUGIN_ID);
  assert.equal(reloaded.status, 'error');
  assert.equal(reloaded.lastError, '内置插件目录已移除');
  assert.equal(reloaded.version, '1.0.0');
});
