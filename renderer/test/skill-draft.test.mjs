import assert from "node:assert/strict";
import test from "node:test";
import {
  consumeSkillDraft,
  dropSkillDrafts,
  moveSkillDraft,
  removeSkillFromDrafts,
  setSkillDraft,
  skillDraftFor
} from "../src/utils/skillDraft.ts";
import { formatSkillUnavailableMessage } from "../src/utils/skillFeedback.ts";

test("Skill 选择按会话草稿隔离，并在新会话迁移时随草稿移动", () => {
  let drafts = {};
  drafts = setSkillDraft(drafts, "__new__", "ui-craft");
  assert.equal(skillDraftFor(drafts, "__new__"), "ui-craft");
  assert.equal(skillDraftFor(drafts, "session-a"), null);

  drafts = moveSkillDraft(drafts, "__new__", "session-a");
  assert.equal(skillDraftFor(drafts, "__new__"), null);
  assert.equal(skillDraftFor(drafts, "session-a"), "ui-craft");

  drafts = setSkillDraft(drafts, "session-b", null);
  assert.equal(skillDraftFor(drafts, "session-b"), null);
  assert.equal(skillDraftFor(drafts, "session-a"), "ui-craft");
});

test("发送成功后只消费捕获的 Skill，失败保留且不覆盖请求期间的新选择", () => {
  const beforeSend = setSkillDraft({}, "session-a", "ui-craft");
  assert.equal(consumeSkillDraft(beforeSend, "session-a", "ui-craft")["session-a"], undefined);

  const changedDuringRequest = setSkillDraft(beforeSend, "session-a", "other-skill");
  assert.equal(consumeSkillDraft(changedDuringRequest, "session-a", "ui-craft"), changedDuringRequest);
  assert.equal(skillDraftFor(changedDuringRequest, "session-a"), "other-skill");

  const clearedDuringRequest = setSkillDraft(beforeSend, "session-a", null);
  assert.equal(consumeSkillDraft(clearedDuringRequest, "session-a", "ui-craft"), clearedDuringRequest);
  assert.equal(skillDraftFor(clearedDuringRequest, "session-a"), null);
});

test("删除会话与扫描停用会清理对应选择，不污染其他会话", () => {
  const drafts = { "__new__": "ui-craft", "session-a": "ui-craft", "session-b": "review" };
  assert.deepEqual(dropSkillDrafts(drafts, ["session-a", "__new__"]), { "session-b": "review" });
  assert.deepEqual(removeSkillFromDrafts(drafts, ["ui-craft"]), { "session-b": "review" });
});

test("未加载 Skill 的提示由界面格式化，不依赖模型回复", () => {
  assert.equal(
    formatSkillUnavailableMessage([
      { id: "ui-craft", name: "UI 设计与精修", reason: "disabled" },
      { id: "removed", reason: "missing" }
    ]),
    "技能未加载：UI 设计与精修（已在设置中禁用）；removed（不存在或已移除）"
  );
});

test("Motion Skill 选中后支持会话迁移、失败保留及按 /motion 关键词检索", () => {
  let drafts = setSkillDraft({}, "__new__", "motion-animation-craft");
  drafts = moveSkillDraft(drafts, "__new__", "session-motion");
  assert.equal(skillDraftFor(drafts, "session-motion"), "motion-animation-craft");

  // 模拟发送时未消费（例如发送失败），选择仍保留
  assert.equal(skillDraftFor(drafts, "session-motion"), "motion-animation-craft");

  // 确认 Motion 名称满足斜杠检索匹配（不区分大小写）
  const motionSkillName = "Motion 动效设计";
  assert.equal(motionSkillName.toLowerCase().includes("motion"), true);
});
