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

test('自主协同默认配置在运行时与渲染层保持一致，渲染层规范化结果可被运行时冻结采用', async () => {
  const runtime = await import('../src/shared/orchestration-profile.ts');
  const contract = await import('../src/shared/contract.ts');
  const renderer = await import('../renderer/src/utils/collaborationMode.ts');
  assert.deepEqual(renderer.DEFAULT_AUTONOMOUS_COLLABORATION_CONFIG, runtime.DEFAULT_AUTONOMOUS_COLLABORATION_CONFIG);
  assert.deepEqual(renderer.normalizeAutonomousConfig({}), runtime.DEFAULT_AUTONOMOUS_COLLABORATION_CONFIG);
  // 渲染层允许保存的每一档配置都必须通过运行时契约校验
  for (const mode of ['auto', 'single', 'parallel']) {
    for (const maxConcurrency of renderer.AUTONOMOUS_CONCURRENCY_OPTIONS) {
      const config = renderer.normalizeAutonomousConfig({
        defaultMode: mode, harnessPolicy: 'manual', enabledHarnesses: ['codex', 'claude-code'], maxConcurrency
      });
      assert.deepEqual(
        contract.autonomousCollaborationConfigSchema.parse(config), config
      );
      const snapshot = runtime.freezeAutonomousSnapshot(config, mode, '2026-12-22T00:00:00.000Z');
      assert.equal(snapshot.mode, mode);
      assert.equal(snapshot.maxConcurrency, maxConcurrency);
      assert.deepEqual(contract.autonomousTurnSnapshotSchema.parse(snapshot), snapshot);
    }
  }
  // 手动引擎池为空是合法配置：由运行时降级为单 Agent，而不是被契约拒绝
  assert.equal(renderer.MAX_AUTONOMOUS_HARNESSES, 16);
  const emptied = renderer.toggleEnabledHarness(['codex'], 'codex', false);
  assert.deepEqual(contract.autonomousCollaborationConfigSchema.parse({ enabledHarnesses: emptied }).enabledHarnesses, []);
});
