import type { StreamEvents } from "../types/contract";

type SkillUnavailableNotice = StreamEvents["skill_unavailable"]["skills"][number];

const reasonLabels: Record<SkillUnavailableNotice["reason"], string> = {
  missing: "不存在或已移除",
  disabled: "已在设置中禁用",
  "plugin-disabled": "所属插件已关闭",
  "project-scope": "不属于当前项目范围"
};

export function formatSkillUnavailableMessage(
  skills: readonly SkillUnavailableNotice[]
): string {
  return `技能未加载：${skills
    .map((skill) => `${skill.name ?? skill.id}（${reasonLabels[skill.reason]}）`)
    .join("；")}`;
}
