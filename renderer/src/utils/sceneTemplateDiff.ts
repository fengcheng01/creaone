export type SceneTemplateField =
  | "label"
  | "shortLabel"
  | "description"
  | "toolsBadge"
  | "defaultRightTab"
  | "instruction";

export type SceneTemplateChange = {
  field: SceneTemplateField;
  label: string;
  current: string;
  next: string;
};

const LABELS: Record<SceneTemplateField, string> = {
  label: "名称",
  shortLabel: "短标签",
  description: "用途摘要",
  toolsBadge: "工具标签",
  defaultRightTab: "默认右栏",
  instruction: "完整指令",
};

export function diffSceneTemplate<T extends Record<SceneTemplateField, string>>(
  current: T,
  template: T,
): SceneTemplateChange[] {
  return (Object.keys(LABELS) as SceneTemplateField[])
    .filter(field => current[field] !== template[field])
    .map(field => ({
      field,
      label: LABELS[field],
      current: current[field],
      next: template[field],
    }));
}
