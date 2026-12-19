import assert from 'node:assert/strict';
import { test } from 'node:test';

// 契约类型已统一从 src/shared/contract.ts 引入，只有渲染层打包不能带入的运行时常量仍各留一份。
test('前后端契约中手工保留的运行时常量与内置场景保持一致', async () => {
  const runtime = await import('../src/shared/contract.ts');
  const renderer = await import('../renderer/src/types/contract.ts');
  assert.deepEqual(renderer.DEFAULT_AGENT_CONFIG, runtime.DEFAULT_AGENT_CONFIG);
  assert.equal(renderer.DEFAULT_GLOBAL_SHORTCUT, runtime.DEFAULT_DESKTOP_CONFIG.globalShortcut);
  assert.deepEqual(renderer.DEFAULT_TRAY_LOW_MEMORY, runtime.DEFAULT_TRAY_LOW_MEMORY);
  assert.ok(Array.isArray(renderer.BUILTIN_SCENES) && renderer.BUILTIN_SCENES.length > 0);
  assert.deepEqual(renderer.BUILTIN_SCENES, runtime.DEFAULT_SCENES);
});
