import {
  FONT_FAMILY_OPTIONS, FONT_WEIGHTS, fontWeightValue, SYSTEM_UI_FONT, INHERIT_UI_FONT,
  SYSTEM_MONO_FONT, resolveFontAvailability, type TypographyProfile,
  type FontChannel, type FontAvailability, type SystemFontMeta
} from "../../../common/appearance.ts";

export const FONT_ROW_HEIGHT = 32;
const recommended = ["Inter", "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", "Source Han Sans SC", "Songti SC", "Georgia", "Segoe UI"];
const monospace = ["JetBrains Mono", "Cascadia Code", "SF Mono", "Menlo", "Consolas", "Fira Code", "Source Code Pro"];

export function fontLabel(family: string) {
  if (family === INHERIT_UI_FONT) return "与界面字体相同";
  return family === SYSTEM_UI_FONT || family === SYSTEM_MONO_FONT ? "系统" : family;
}

const weightLabels: Record<number, string> = {
  100: "极细", 200: "特细", 300: "细体", 400: "常规", 500: "中等",
  600: "半粗", 700: "粗体", 800: "特粗", 900: "黑体"
};

export function weightLabel(weight: number) {
  return (weightLabels[weight] ?? "字重") + " " + weight;
}

export function fontWeightOptions(profile: TypographyProfile, channel: FontChannel, fonts: SystemFontMeta[] | null) {
  const selected = fontWeightValue(profile[`${channel}FontWeight`]);
  const family = profile[`${channel}FontFamily`];
  const effective = family === INHERIT_UI_FONT ? profile.uiFontFamily : family;
  const system = effective === SYSTEM_UI_FONT || effective === SYSTEM_MONO_FONT;
  const font = system ? undefined : fonts?.find(item => item.family.toLowerCase() === effective.toLowerCase());
  const native = [...new Set(font?.weights)].sort((a, b) => a - b);
  // 未扫描、系统回退栈和空清单都无法证明某一字重缺失。
  const other = [...new Set([...Object.values(FONT_WEIGHTS), selected])]
    .filter(weight => !native.includes(weight)).sort((a, b) => a - b);
  const fallback = native.length > 0 && !native.includes(selected);
  const group = native.length ? "浏览器匹配或合成" : system ? "系统字体" :
    fonts && !font ? "回退字体" : "字重未检测";
  return { selected, native, other, fallback, group };
}

type FontRow =
  | { title: string }
  | { family: string; status: FontAvailability; mono?: boolean };

export function fontRows(channel: FontChannel, fonts: SystemFontMeta[] | null, monoOnly: boolean, query: string) {
  const installed = fonts && new Set(fonts.map(f => f.family.toLowerCase()));
  const rows: FontRow[] = [];
  const matches = (name: string) => fontLabel(name).toLowerCase().includes(query.trim().toLowerCase());
  for (const family of FONT_FAMILY_OPTIONS[channel]) {
    if (matches(family)) rows.push({ family, status: "installed" });
  }
  const suggestions = (monoOnly ? monospace : [...recommended, ...monospace])
    .filter(name => matches(name) && !installed?.has(name.toLowerCase()));
  if (suggestions.length) {
    rows.push({ title: "常见推荐" });
    for (const family of suggestions) {
      rows.push({ family, status: resolveFontAvailability(family, installed), mono: monospace.includes(family) });
    }
  }
  const available = fonts?.filter(f => (!monoOnly || f.monospace) && matches(f.family));
  if (available?.length) {
    rows.push({ title: "本机已安装 · " + available.length });
    for (const font of available) rows.push({ family: font.family, status: "installed", mono: font.monospace });
  }
  return rows;
}

export function visibleFontRange(scrollTop: number, count: number) {
  // 浮层总高上限 360px，按最大可见行数预留上下各 4 行。
  const start = Math.max(0, Math.floor(scrollTop / FONT_ROW_HEIGHT) - 4);
  return { start, end: Math.min(count, start + 20) };
}

export function fontPickerBounds(anchor: Pick<DOMRect, "top" | "bottom" | "right">, width: number, height: number) {
  const margin = 8;
  const above = anchor.top - 6 - margin;
  const below = height - margin - anchor.bottom - 6;
  const best = Math.max(above, below);
  const maxHeight = Math.min(360, height - 2 * margin, best >= 200 ? best : Infinity);
  const preferred = below >= above ? anchor.bottom + 6 : anchor.top - 6 - maxHeight;
  const popoverWidth = Math.min(390, width - 2 * margin);
  return {
    width: popoverWidth,
    left: Math.max(margin, Math.min(anchor.right - popoverWidth, width - margin - popoverWidth)),
    top: Math.max(margin, Math.min(preferred, height - margin - maxHeight)),
    maxHeight
  };
}
