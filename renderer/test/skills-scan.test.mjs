/**
 * 前端 Skill 扫描全量刷新与来源统计回归测试（覆盖 ISS-001）
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  computeSkillSourceCounts,
  filterEnabledChatSkills,
  mergeScannedSkills,
  refreshSkillsAfterScan
} from "../src/utils/skills.ts";

const SEED_PLUGINS = [
  {
    id: "builtin-coding",
    name: "编码增强插件",
    version: "1.0.0",
    source: "builtin",
    description: "内置编码插件",
    enabled: true,
    status: "ready",
    lastError: null
  }
];

const SEED_SKILLS = [
  {
    id: "builtin-1",
    pluginId: "builtin-coding",
    source: "builtin",
    scene: "coding",
    name: "代码重构工作法",
    contentMd: "# 重构",
    enabled: true
  },
  {
    id: "builtin-2",
    pluginId: "builtin-coding",
    source: "builtin",
    scene: "coding",
    name: "单测补全",
    contentMd: "# 单测",
    enabled: true
  },
  {
    id: "builtin-3",
    pluginId: "builtin-coding",
    source: "builtin",
    scene: "triage",
    name: "日志定位",
    contentMd: "# 排查",
    enabled: true
  },
  {
    id: "builtin-4",
    pluginId: "builtin-coding",
    source: "builtin",
    scene: "review",
    name: "架构评审",
    contentMd: "# 评审",
    enabled: true
  },
  {
    id: "builtin-5",
    pluginId: "builtin-coding",
    source: "builtin",
    scene: "office",
    name: "周报汇总",
    contentMd: "# 周报",
    enabled: true
  },
  {
    id: "local-1",
    pluginId: null,
    source: "local",
    scene: "coding",
    name: "我的自定义规范",
    contentMd: "# 自定义",
    enabled: true
  }
];

const DISCOVERED_SKILL = {
  id: "disc-1",
  pluginId: null,
  source: "discovered",
  scene: "coding",
  name: "本机外部 Skill",
  description: "本地扫描发现",
  installPath: "C:\\Users\\demo\\.agents\\skills\\demo\\SKILL.md",
  contentMd: "# Demo",
  enabled: false
};

test("ISS-001: 扫描后通过 listExtensions 获取全量列表，内置与自定义 Skill 不丢失", async () => {
  // 模拟后端契约行为：scanSkills 仅返回本次扫描到的 discovered 条目，listExtensions 返回完整清单
  const scanFn = async () => ({
    added: 1,
    updated: 0,
    skills: [DISCOVERED_SKILL]
  });
  const listExtensionsFn = async () => ({
    plugins: SEED_PLUGINS,
    skills: [...SEED_SKILLS, DISCOVERED_SKILL]
  });

  const outcome = await refreshSkillsAfterScan(scanFn, listExtensionsFn, SEED_SKILLS);

  assert.equal(outcome.scanResult.added, 1);
  assert.equal(outcome.skills.length, 7);

  const counts = computeSkillSourceCounts(outcome.skills);
  assert.deepEqual(counts, {
    all: 7,
    builtin: 5,
    discovered: 1,
    local: 1
  });

  // 对话区「⚡ 选择 Skill」菜单保留所有已启用的内置与自定义 Skill，并过滤未启用的本机扫描 Skill
  const chatSkills = filterEnabledChatSkills(outcome.skills, outcome.plugins ?? SEED_PLUGINS);
  assert.equal(chatSkills.length, 6);
  assert.ok(chatSkills.some((s) => s.id === "builtin-1"));
  assert.ok(chatSkills.some((s) => s.id === "local-1"));
  assert.ok(!chatSkills.some((s) => s.id === "disc-1"));
});

test("ISS-001: 当全量扩展刷新失败时，降级合并仍保留全部内置与自定义 Skill", async () => {
  const scanFn = async () => ({
    added: 1,
    updated: 0,
    skills: [DISCOVERED_SKILL]
  });
  const failingListExtensionsFn = async () => {
    throw new Error("network error");
  };

  const outcome = await refreshSkillsAfterScan(scanFn, failingListExtensionsFn, SEED_SKILLS);

  assert.equal(outcome.plugins, null);
  assert.equal(outcome.skills.length, 7);

  const counts = computeSkillSourceCounts(outcome.skills);
  assert.deepEqual(counts, {
    all: 7,
    builtin: 5,
    discovered: 1,
    local: 1
  });
});

test("mergeScannedSkills 对重复扫描同一 id 执行原地更新而非重复追加", () => {
  const prev = [...SEED_SKILLS, DISCOVERED_SKILL];
  const updatedDiscovered = {
    ...DISCOVERED_SKILL,
    description: "更新后的描述",
    enabled: true
  };

  const merged = mergeScannedSkills(prev, [updatedDiscovered]);
  assert.equal(merged.length, 7);
  const found = merged.find((s) => s.id === "disc-1");
  assert.equal(found?.description, "更新后的描述");
  assert.equal(found?.enabled, true);
});
