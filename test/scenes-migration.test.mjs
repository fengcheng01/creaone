import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DEFAULT_SCENES } from '../src/shared/contract.ts';
import { Store } from '../src/storage/db.ts';

test('旧版未改动的内置场景自动升级，用户编辑过的内置场景与自定义场景完全保留', t => {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'creaone-scenes-migrate-')));
  const store = new Store(home);
  t.after(() => {
    try {
      store.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  // 模拟旧版数据库写入：未更新的旧内置条目 + 用户编辑过的 office + 缺少可选字段的自定义场景
  const legacyOverrides = [
    {
      id: 'coding', label: '编码工作', shortLabel: '编码',
      description: '旧描述', toolsBadge: '旧徽章', instruction: '旧的一句话指令',
      defaultRightTab: 'diff', isBuiltin: true, updatedAt: '',
    },
    {
      id: 'office', label: '我的办公模式', shortLabel: '办公',
      description: '用户自定义描述', toolsBadge: '自定义徽章', instruction: '用户自定义办公规范',
      defaultRightTab: 'table', isBuiltin: true, updatedAt: '2026-01-01T00:00:00.000Z',
    },
    {
      id: 'legacy_custom', label: '合同审校', instruction: '逐条核对违约责任。',
    },
  ];
  store.run(
    "INSERT INTO app_settings VALUES ('scenes',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
    JSON.stringify(legacyOverrides),
  );

  const migrated = store.scenes();
  const coding = migrated.find(s => s.id === 'coding');
  const office = migrated.find(s => s.id === 'office');
  const custom = migrated.find(s => s.id === 'legacy_custom');
  const defaultCoding = DEFAULT_SCENES.find(s => s.id === 'coding');

  assert.equal(coding.instruction, defaultCoding.instruction, '未修改的内置场景应升级到新默认指令');
  assert.equal(office.label, '我的办公模式', '用户修改过的内置场景不得被覆盖');
  assert.equal(office.instruction, '用户自定义办公规范');
  assert.equal(custom.label, '合同审校');
  assert.equal(custom.shortLabel, '合同审校');
  assert.equal(custom.defaultRightTab, 'diff');
  assert.equal(custom.isBuiltin, false);
});
